import { DurableObject } from 'cloudflare:workers';
import { jwtVerify } from 'jose';
import { z } from 'zod';
import { app } from '../server/app';
import { BucketState, participantPath, roomPath, type ParticipantRow, type Presence, type RoomRow } from '../server/state';
import { workerConfig } from '../server/config';
import { withRuntime } from '../server/runtime';
import { signalKey } from '../server/signals';
import { builtAssets } from './assets';
import { contentSecurityPolicy } from '../server/security';

type Attachment = { id: string; room: string; name: string; connection: string };
const signal = z.object({ to: z.uuid(), connection: z.uuid(), data: z.union([
  z.object({ description: z.object({ type: z.enum(['offer', 'answer']), sdp: z.string().max(20000) }) }),
  z.object({ candidate: z.object({ candidate: z.string().max(8000), sdpMid: z.string().nullable().optional(), sdpMLineIndex: z.number().int().nullable().optional(), usernameFragment: z.string().nullable().optional() }).nullable() }),
]) });
const variables = (env: Env) => Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
const disabled = (env: Env) => {
  const value = (env as Env & { SITE_ENABLED?: string | boolean }).SITE_ENABLED;
  return value === false || value === 'false';
};
const maintenance = () => new Response('Doubletake is temporarily offline.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

export class RoomCoordinator extends DurableObject<Env> {
  private presence = new Map<string, Presence>();
  private locks = new Map<string, Promise<unknown>>();
  private roomState = new BucketState(['admins/', 'oauth/']);
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    for (const socket of this.ctx.getWebSockets()) {
      const peer = socket.deserializeAttachment() as Attachment;
      this.presence.set(peer.id, { heartbeat: Date.now(), ready: 0, recording_take: null, detail: '{}' });
    }
  }
  async fetch(request: Request) {
    if (disabled(this.env)) return maintenance();
    const vars = variables(this.env), config = workerConfig(vars);
    // Room-owned records have exactly one writer. Auth/catalog records can change in another actor.
    const state = /^\/api\/rooms\/[a-f0-9-]+(?:\/|$)/.test(new URL(request.url).pathname) ? this.roomState : new BucketState();
    return withRuntime({ config, state, presence: this.presence, locks: this.locks, bucket: this.env.CAPTURE_BUCKET, variables: vars, publish: async (source, target, size, checksum) => {
      const bucket = this.env.CAPTURE_BUCKET;
      const accepted = await bucket.head(target);
      if (accepted) return accepted.size === size && accepted.customMetadata?.sha256 === checksum;
      // A native R2 GET supplies one immutable object snapshot; stream it without buffering.
      const object = await bucket.get(source);
      if (!object || object.size !== size || object.customMetadata?.sha256 !== checksum) return false;
      const saved = await bucket.put(target, object.body, { onlyIf: { etagDoesNotMatch: '*' }, httpMetadata: object.httpMetadata, customMetadata: object.customMetadata });
      if (saved) return true;
      const winner = await bucket.head(target);
      return winner?.size === size && winner.customMetadata?.sha256 === checksum;
    } }, async () => {
      const url = new URL(request.url), match = url.pathname.match(/^\/api\/rooms\/([a-f0-9-]+)\/signals$/);
      if (match) return this.upgrade(request, match[1], state, config.origin, config.allowedOrigins);
      return app.fetch(request);
    });
  }
  private async upgrade(request: Request, room: string, state: BucketState, origin: string, allowed: string[]) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return Response.json({ error: 'WebSocket required' }, { status: 426 });
    const suppliedOrigin = request.headers.get('Origin');
    if (!suppliedOrigin || suppliedOrigin !== origin && !allowed.includes(suppliedOrigin)) return Response.json({ error: 'Origin not allowed' }, { status: 403 });
    const protocols = request.headers.get('Sec-WebSocket-Protocol')?.split(',').map(s => s.trim()) || [];
    const token = protocols.find(p => p.startsWith('ticket.'))?.slice(7);
    if (!protocols.includes('doubletake') || !token || token.length > 2000) return Response.json({ error: 'Signaling ticket required' }, { status: 401 });
    try {
      // Decode only to locate the verification key. Authorization follows signature verification.
      const encoded = token.split('.')[1];
      const claim = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)))) as { sub?: string };
      if (!z.uuid().safeParse(claim.sub).success) throw new Error('Invalid subject');
      const p = await state.get<ParticipantRow>(participantPath(room, claim.sub!));
      if (!p) throw new Error('Unknown participant');
      const studio = await state.get<RoomRow>(roomPath(room));
      if (!studio || studio.closed) throw new Error('Studio is closed');
      const { payload } = await jwtVerify(token, signalKey(p), { algorithms: ['HS256'], requiredClaims: ['sub', 'jti', 'exp'] });
      if (payload.room !== room || payload.sub !== p.id || !z.uuid().safeParse(payload.jti).success) throw new Error('Wrong room');
      const used = `signal-tickets/${payload.jti}`;
      if (await state.get(used)) throw new Error('Ticket already used');
      await state.put(used, { expires: payload.exp });
      const pair = new WebSocketPair(), client = pair[0], server = pair[1];
      const attachment: Attachment = { id: p.id, room, name: p.name, connection: crypto.randomUUID() };
      const peers: Attachment[] = [];
      for (const socket of this.ctx.getWebSockets()) {
        const other = socket.deserializeAttachment() as Attachment;
        if (other.id === p.id) socket.close(4001, 'Replaced by another connection');
        else peers.push(other);
      }
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment(attachment);
      server.send(JSON.stringify({ type: 'welcome', self: attachment, peers }));
      this.broadcast({ type: 'joined', peer: attachment }, server);
      return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'doubletake' } });
    } catch { return Response.json({ error: 'Invalid or expired signaling ticket' }, { status: 401 }); }
  }
  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (disabled(this.env)) { socket.close(1008, 'Studio offline'); return; }
    if (typeof message !== 'string' || message.length > 24000) { socket.close(1009, 'Signal too large'); return; }
    try {
      const input = signal.parse(JSON.parse(message));
      const sender = socket.deserializeAttachment() as Attachment;
      for (const target of this.ctx.getWebSockets()) {
        const peer = target.deserializeAttachment() as Attachment;
        if (peer.id === input.to && peer.connection === input.connection) {
          target.send(JSON.stringify({ type: 'signal', from: sender.id, connection: sender.connection, data: input.data }));
          return;
        }
      }
    } catch { socket.close(1008, 'Invalid signal'); }
  }
  webSocketClose(socket: WebSocket) {
    const peer = socket.deserializeAttachment() as Attachment;
    this.broadcast({ type: 'left', id: peer.id, connection: peer.connection }, socket);
  }
  webSocketError(socket: WebSocket) { this.webSocketClose(socket); socket.close(1011, 'Signaling disconnected'); }
  private broadcast(message: unknown, except: WebSocket) {
    const encoded = JSON.stringify(message);
    for (const socket of this.ctx.getWebSockets()) if (socket !== except) { try { socket.send(encoded); } catch { /* Closing sockets are removed by the runtime. */ } }
  }
}

export default {
  async fetch(request: Request, env: Env) {
    if (disabled(env)) return maintenance();
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const room = url.pathname.match(/^\/api\/rooms\/([a-f0-9-]+)(?:\/|$)/)?.[1];
      return env.ROOMS.getByName(room ? `room:${room}` : 'catalog').fetch(request);
    }
    const path = /^\/studio\/[a-f0-9-]+(?:\/takes)?\/?$/.test(url.pathname) ? '/' : url.pathname;
    if (!['/', '/record.html', '/app.js', '/record.js', '/style.css', '/sw.js', '/pcm-worklet.js', '/mic-meter-worklet.js'].includes(path)
      && !/^\/(?:(?:app|record)\.[a-f0-9]{16}\.js|style\.[a-f0-9]{16}\.css)$/.test(path)) return new Response('Not found', { status: 404 });
    if (!['GET', 'HEAD'].includes(request.method)) return new Response('Method not allowed', { status: 405 });
    // Assets only: no bucket media delivery or VOD route is introduced here.
    const assetURL = new URL(path, request.url);
    const embedded = builtAssets[path];
    const response = env.ASSETS ? await env.ASSETS.fetch(new Request(assetURL.toString(), request)) : embedded ? new Response(request.method === 'HEAD' ? null : Uint8Array.from(atob(embedded.body), c => c.charCodeAt(0)), { headers: { 'Content-Type': embedded.type, ETag: embedded.etag, 'Cache-Control': 'no-cache' } }) : new Response('Not found', { status: 404 });
    const headers = new Headers(response.headers);
    headers.set('Referrer-Policy', 'no-referrer'); headers.set('X-Content-Type-Options', 'nosniff'); headers.set('X-Frame-Options', 'DENY');
    headers.set('Content-Security-Policy', contentSecurityPolicy(env.CLERK_PUBLISHABLE_KEY || ''));
    if (path === '/sw.js') headers.set('Cache-Control', 'no-cache');
    return new Response(response.body, { status: response.status, headers });
  },
} satisfies ExportedHandler<Env>;
