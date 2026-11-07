import type { Identity } from './local';
export type CallCredentials = { provider: 'none' } | { provider: 'bucket'; iceServers: RTCIceServer[] };
export type CallEvents = {
  status: (label: string, connected?: boolean) => void;
  participant: (id: string, name: string) => HTMLElement;
  removed: (id: string) => void;
  autoplay: () => void;
};
export interface StudioCall { disconnect(): Promise<void>; mute(kind: 'audio' | 'video', muted: boolean): void; }
export async function connectStudioCall(credentials: CallCredentials, stream: MediaStream, events: CallEvents, identity?: Identity, signal?: AbortSignal): Promise<StudioCall> {
  if (credentials.provider === 'none') { events.status('SOLO MODE'); return { disconnect: async () => {}, mute: () => {} }; }
  if (!identity) throw new Error('Participant identity required.');
  const { connectP2P } = await import('./p2p');
  if (signal?.aborted) throw new DOMException('Call canceled', 'AbortError');
  return connectP2P(credentials.iceServers, new MediaStream(stream.getTracks().map(track => track.clone())), events, identity, signal);
}
