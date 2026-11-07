import { api, roomPath } from './api';
import type { Identity } from './local';
import type { CallEvents, StudioCall } from './call';
import { bucketSession } from './bucket/session';
import { bucketSignals, type SignalSocket } from './bucket/signals';

type Peer = { id: string; name: string; connection: string };
type Link = { peer: Peer; pc: RTCPeerConnection; candidates: RTCIceCandidateInit[]; queue: Promise<void>; retry?: ReturnType<typeof setTimeout> };
export async function connectP2P(iceServers: RTCIceServer[], stream: MediaStream, events: CallEvents, identity: Identity, signal?: AbortSignal): Promise<StudioCall> {
  const links = new Map<string, Link>();
  let socket: SignalSocket | undefined, stopped = false, connected = false;
  let retry: ReturnType<typeof setTimeout> | undefined, ping: ReturnType<typeof setInterval> | undefined, relayRefresh: ReturnType<typeof setInterval> | undefined, backoff = 1000;
  const send = (peer: Peer, data: unknown) => { if (socket?.readyState === 1) socket.send(JSON.stringify({ to: peer.id, connection: peer.connection, data })); };
  const remove = (id: string) => { const link = links.get(id); if (!link) return; clearTimeout(link.retry); link.pc.close(); links.delete(id); events.removed(id); };
  const offer = async (link: Link, restart = false) => {
    await link.pc.setLocalDescription(await link.pc.createOffer({ iceRestart: restart }));
    if (link.pc.localDescription) send(link.peer, { description: link.pc.localDescription.toJSON() });
  };
  const add = (peer: Peer) => {
    if (peer.id === identity.participantId) return;
    if (links.get(peer.id)?.peer.connection === peer.connection) return;
    remove(peer.id);
    const pc = new RTCPeerConnection({ iceServers });
    const link: Link = { peer, pc, candidates: [], queue: Promise.resolve() }; links.set(peer.id, link);
    const tile = events.participant(peer.id, peer.name);
    const video = document.createElement('video'); video.autoplay = true; video.playsInline = true; video.muted = true;
    const audio = document.createElement('audio'); audio.autoplay = true; tile.append(video, audio);
    pc.ontrack = event => {
      const element = event.track.kind === 'audio' ? audio : video;
      element.srcObject = new MediaStream([event.track]); void element.play().catch(events.autoplay);
    };
    pc.onicecandidate = event => send(peer, { candidate: event.candidate?.toJSON() ?? null });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') { clearTimeout(link.retry); link.retry = undefined; events.status('P2P CALL CONNECTED', true); }
      if (['failed', 'disconnected'].includes(pc.connectionState)) {
        events.status('RECONNECTING');
        if (identity.participantId < peer.id && !link.retry) link.retry = setTimeout(() => {
          link.retry = undefined;
          link.queue = link.queue.then(() => offer(link, true)).catch(() => events.status('CALL CONNECTION FAILED'));
        }, 4000);
      }
    };
    for (const track of stream.getTracks()) {
      pc.addTransceiver(track, { direction: 'sendrecv', streams: [stream], ...(track.kind === 'video' ? { sendEncodings: [{ maxBitrate: 900000, maxFramerate: 24, scaleResolutionDownBy: 2 }] } : {}) });
    }
    if (identity.participantId < peer.id) link.queue = offer(link).catch(() => events.status('CALL CONNECTION FAILED'));
  };
  const disconnect = async () => {
    signal?.removeEventListener('abort', abort); clearTimeout(timeout);
    stopped = true; clearTimeout(retry); clearInterval(ping); clearInterval(relayRefresh); socket?.close();
    for (const id of [...links.keys()]) remove(id);
    stream.getTracks().forEach(track => track.stop());
  };
  let ready!: () => void, failed!: (error: Error) => void;
  const firstConnection = new Promise<void>((resolve, reject) => { ready = resolve; failed = reject; });
  const timeout = setTimeout(() => { if (!connected) { failed(new Error('P2P signaling could not connect')); void disconnect(); } }, 20000);
  const abort = () => { failed(new DOMException('Call canceled', 'AbortError')); void disconnect(); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  async function open() {
    if (stopped) return;
    try {
      if (connected) {
        const credentials = await api<{ iceServers: RTCIceServer[] }>(`${roomPath(identity)}/call`, { method: 'POST', identity, body: {} });
        iceServers = credentials.iceServers;
      }
      const workspace = bucketSession();
      if (!workspace || workspace.id !== identity.workspace) throw new Error('Reconnect the studio’s bucket.');
      if (stopped) return;
      const ws = bucketSignals(workspace, identity); socket = ws;
      ws.onmessage = (event: { data: string }) => {
        if (event.data === 'pong' || stopped || socket !== ws) return;
        let message: any; try { message = JSON.parse(event.data); } catch { return; }
        if (message.type === 'welcome') {
          for (const id of [...links.keys()]) remove(id);
          for (const peer of message.peers as Peer[]) add(peer);
          connected = true; backoff = 1000; clearTimeout(timeout); ready(); events.status('P2P CALL READY', true);
          clearInterval(ping); ping = setInterval(() => { if (ws.readyState === 1) ws.send('ping'); }, 25000);
        } else if (message.type === 'joined') add(message.peer);
        else if (message.type === 'left') { if (links.get(message.id)?.peer.connection === message.connection) remove(message.id); }
        else if (message.type === 'signal') {
          const link = links.get(message.from);
          if (!link || link.peer.connection !== message.connection) return;
          link.queue = link.queue.then(async () => {
            if (message.data.description) {
              await link.pc.setRemoteDescription(message.data.description);
              for (const candidate of link.candidates.splice(0)) await link.pc.addIceCandidate(candidate);
              if (message.data.description.type === 'offer') {
                await link.pc.setLocalDescription(await link.pc.createAnswer());
                send(link.peer, { description: link.pc.localDescription!.toJSON() });
              }
            } else if (message.data.candidate) {
              if (link.pc.remoteDescription) await link.pc.addIceCandidate(message.data.candidate);
              else link.candidates.push(message.data.candidate);
            }
          }).catch(() => events.status('CALL CONNECTION FAILED'));
        }
      };
      ws.onerror = () => ws.close();
      ws.onclose = (event: { code: number }) => {
        clearInterval(ping);
        if (stopped || socket !== ws) return;
        if (event.code === 4001) { events.status('CALL OPEN IN ANOTHER TAB'); void disconnect(); return; }
        events.status('RECONNECTING');
        retry = setTimeout(() => void open(), backoff); backoff = Math.min(15000, backoff * 2);
      };
    } catch {
      if (!connected) { clearTimeout(timeout); failed(new Error('P2P call could not start')); await disconnect(); }
      else if (!stopped) { retry = setTimeout(() => void open(), backoff); backoff = Math.min(15000, backoff * 2); }
    }
  }
  void open();
  await firstConnection;
  let iceVersion = JSON.stringify(iceServers);
  relayRefresh = setInterval(() => {
    void api<{ iceServers: RTCIceServer[] }>(`${roomPath(identity)}/call`, { method: 'POST', identity, body: {} }).then(credentials => {
      const next = JSON.stringify(credentials.iceServers); if (stopped || next === iceVersion) return;
      iceVersion = next; iceServers = credentials.iceServers;
      for (const link of links.values()) {
        link.pc.setConfiguration({ ...link.pc.getConfiguration(), iceServers });
        if (identity.participantId < link.peer.id) link.queue = link.queue.then(() => offer(link, true)).catch(() => events.status('CALL CONNECTION FAILED'));
      }
    }).catch(() => {});
  }, 60000);
  return { disconnect, mute: (kind, muted) => stream.getTracks().filter(track => track.kind === kind).forEach(track => { track.enabled = !muted; }) };
}
