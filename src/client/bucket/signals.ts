import type { BucketWorkspace } from './workspace';
import type { Identity } from '../local';
import { z } from 'zod';

type Peer = { id: string; name: string; connection: string };
type Signal = { to: string; connection: string; data: unknown };
type Mailbox = Peer & { heartbeat: number; messages: (Signal & { seq: number })[] };
const messageSchema = z.object({ seq: z.number().int().positive(), to: z.uuid(), connection: z.uuid(), data: z.union([
  z.object({ description: z.object({ type: z.enum(['offer', 'answer']), sdp: z.string().max(20000) }) }),
  z.object({ candidate: z.object({ candidate: z.string().max(8000), sdpMid: z.string().nullable().optional(), sdpMLineIndex: z.number().int().nullable().optional(), usernameFragment: z.string().nullable().optional() }).nullable() }),
]) });
const mailboxSchema = z.object({ id: z.uuid(), name: z.string().max(60), connection: z.uuid(), heartbeat: z.number().finite(), messages: z.array(messageSchema).max(256) });
export interface SignalSocket {
  readyState: number;
  onmessage: ((event: { data: string }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: (() => void) | null;
  send(message: string): void;
  close(code?: number): void;
}
// Each peer owns one mailbox. Signaling is disposable bucket data, never capture authority.
export function bucketSignals(workspace: BucketWorkspace, identity: Identity): SignalSocket {
  const self: Mailbox = { id: identity.participantId, name: identity.name, connection: crypto.randomUUID(), heartbeat: Date.now(), messages: [] };
  const key = `${workspace.roomRoot(identity.room)}public/participants/${identity.participantId}/signal.json`;
  let etag: string | null = null, stopped = false, timer: ReturnType<typeof setTimeout> | undefined, first = true, seq = 0;
  let writing = Promise.resolve();
  const peers = new Map<string, Peer>(), seen = new Map<string, number>();
  const emit = (value: unknown) => socket.onmessage?.({ data: JSON.stringify(value) });
  const save = () => {
    writing = writing.catch(() => {}).then(async () => {
      const previous = await workspace.write.get<Mailbox>(key);
      if (previous && previous.value.connection !== self.connection && !first && previous.etag !== etag) { socket.close(4001); throw new Error('Call opened on another device.'); }
      await workspace.write.put(key, { ...self, heartbeat: stopped ? 0 : Date.now() }, previous?.etag || null);
      etag = (await workspace.write.get<Mailbox>(key))?.etag || null;
    });
    return writing;
  };
  const socket: SignalSocket = {
    readyState: 0, onmessage: null, onclose: null, onerror: null,
    send(message) {
      if (message === 'ping') { socket.onmessage?.({ data: 'pong' }); return; }
      if (stopped) return;
      const signal = JSON.parse(message) as Signal;
      self.messages.push({ ...signal, seq: ++seq });
      self.messages = self.messages.slice(-256);
      void save().catch(() => socket.onerror?.());
    },
    close(code = 1000) { if (stopped) return; stopped = true; socket.readyState = 3; clearTimeout(timer); if (code !== 4001) void save().catch(() => {}); socket.onclose?.({ code }); },
  };
  async function tick() {
    if (stopped) return;
    try {
      await save();
      if (stopped) return;
      const keys = await workspace.read.list(`${workspace.roomRoot(identity.room)}public/participants/`);
      const root = `${workspace.roomRoot(identity.room)}public/participants/`, mailboxes: Mailbox[] = [];
      for (const path of keys) {
        const match = path.slice(root.length).match(/^([a-f0-9-]{36})\/signal\.json$/); if (!match || path === key) continue;
        const stored = await workspace.read.get(path); if (!stored) continue;
        const parsed = mailboxSchema.safeParse(stored.value);
        if (!parsed.success || parsed.data.id !== match[1]) continue;
        if (parsed.data.heartbeat > Date.now() - 15000) mailboxes.push(parsed.data);
      }
      const active = new Set(mailboxes.map(m => m.id));
      if (first) { socket.readyState = 1; emit({ type: 'welcome', self, peers: mailboxes.map(({ id, name, connection }) => ({ id, name, connection })) }); first = false; }
      for (const [id, peer] of peers) if (!active.has(id)) { emit({ type: 'left', id, connection: peer.connection }); peers.delete(id); }
      for (const peer of mailboxes) {
        if (peers.get(peer.id)?.connection !== peer.connection) { emit({ type: 'joined', peer: { id: peer.id, name: peer.name, connection: peer.connection } }); peers.set(peer.id, peer); }
        const last = seen.get(peer.connection) || 0;
        for (const signal of peer.messages) if (signal.seq > last && signal.to === self.id && signal.connection === self.connection) emit({ type: 'signal', from: peer.id, connection: peer.connection, data: signal.data });
        seen.set(peer.connection, Math.max(last, ...peer.messages.map(s => s.seq)));
      }
    } catch { socket.onerror?.(); }
    if (!stopped) timer = setTimeout(() => void tick(), 1500);
  }
  setTimeout(() => void tick(), 0);
  return socket;
}
