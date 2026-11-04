import type { Identity } from './local';
import { Room, RoomEvent, Track } from 'livekit-client';
import type { RTKParticipant } from '@cloudflare/realtimekit';
export type CallCredentials = { provider: 'none' } | { provider: 'p2p'; iceServers: RTCIceServer[] } | { provider: 'bucket'; iceServers: RTCIceServer[] } | { provider: 'livekit'; url: string; token: string } | { provider: 'realtimekit'; token: string };
export type CallEvents = {
  status: (label: string, connected?: boolean) => void;
  participant: (id: string, name: string) => HTMLElement;
  removed: (id: string) => void;
  autoplay: () => void;
};
export interface StudioCall { disconnect(): Promise<void>; mute(kind: 'audio' | 'video', muted: boolean): void; }
function play(element: HTMLMediaElement, events: CallEvents) { void element.play().catch(events.autoplay); }
export async function connectStudioCall(credentials: CallCredentials, stream: MediaStream, events: CallEvents, identity?: Identity): Promise<StudioCall> {
  if (credentials.provider === 'none') {
    events.status('SOLO MODE');
    return { disconnect: async () => {}, mute: () => {} };
  }
  const clones = stream.getTracks().map(track => track.clone());
  if (credentials.provider === 'p2p' || credentials.provider === 'bucket') {
    if (!identity) { clones.forEach(t => t.stop()); throw new Error('Participant identity required'); }
    const { connectP2P } = await import('./p2p');
    return connectP2P(credentials.iceServers, new MediaStream(clones), events, identity);
  }
  if (credentials.provider === 'livekit') {
    const room = new Room({ adaptiveStream: true, dynacast: true, publishDefaults: { simulcast: false, videoEncoding: { maxBitrate: 1000000, maxFramerate: 24 }, stopMicTrackOnMute: false } });
    room.on(RoomEvent.TrackSubscribed, (track, _publication, p) => {
      const element = track.attach(); element.autoplay = true;
      if (element instanceof HTMLVideoElement) element.playsInline = true;
      events.participant(p.identity, p.name || 'Guest').append(element); play(element, events);
    });
    room.on(RoomEvent.TrackUnsubscribed, track => track.detach().forEach(e => e.remove()));
    room.on(RoomEvent.ParticipantConnected, p => events.participant(p.identity, p.name || 'Guest'));
    room.on(RoomEvent.ParticipantDisconnected, p => events.removed(p.identity));
    room.on(RoomEvent.Reconnecting, () => events.status('RECONNECTING'));
    room.on(RoomEvent.Reconnected, () => events.status('CALL CONNECTED', true));
    room.on(RoomEvent.Disconnected, () => events.status('CALL DISCONNECTED'));
    try {
      await room.connect(credentials.url, credentials.token, { websocketTimeout: 5000, peerConnectionTimeout: 10000 });
      for (const track of clones) await room.localParticipant.publishTrack(track, { source: track.kind === 'video' ? Track.Source.Camera : Track.Source.Microphone });
      for (const p of room.remoteParticipants.values()) events.participant(p.identity, p.name || 'Guest');
      events.status('CALL CONNECTED', true);
      return { disconnect: async () => { await room.disconnect(); clones.forEach(t => t.stop()); }, mute: (kind, muted) => { clones.filter(t => t.kind === kind).forEach(t => { t.enabled = !muted; }); } };
    } catch (error) { await room.disconnect(); clones.forEach(t => t.stop()); throw error; }
  }
  const { default: RealtimeKit } = await import('@cloudflare/realtimekit');
  let meeting: Awaited<ReturnType<typeof RealtimeKit.init>>;
  try { meeting = await RealtimeKit.init({ authToken: credentials.token, defaults: { audio: false, video: false, autoSwitchAudioDevice: false }, overrides: { simulcastConfig: { encodings: [{ maxBitrate: 900000, scaleResolutionDownBy: 2 }] } } }); }
  catch (error) { clones.forEach(t => t.stop()); throw error; }
  const removers: Array<() => void> = [];
  const peers = new Set<string>();
  const add = (p: RTKParticipant) => {
    if (peers.has(p.id)) return; peers.add(p.id);
    const id = p.customParticipantId || p.id;
    const tile = events.participant(id, p.name || 'Guest');
    const video = document.createElement('video'); video.autoplay = true; video.playsInline = true; video.muted = true;
    const audio = document.createElement('audio'); audio.autoplay = true;
    tile.append(video, audio);
    const updateVideo = () => { video.srcObject = p.videoEnabled && p.videoTrack ? new MediaStream([p.videoTrack]) : null; if (video.srcObject) play(video, events); };
    const updateAudio = () => { audio.srcObject = p.audioEnabled && p.audioTrack ? new MediaStream([p.audioTrack]) : null; if (audio.srcObject) play(audio, events); };
    p.on('videoUpdate', updateVideo); p.on('audioUpdate', updateAudio);
    removers.push(() => { p.removeListener('videoUpdate', updateVideo); p.removeListener('audioUpdate', updateAudio); video.srcObject = null; audio.srcObject = null; });
    updateVideo(); updateAudio();
  };
  meeting.participants.joined.on('participantJoined', add);
  meeting.participants.joined.on('participantLeft', p => { peers.delete(p.id); events.removed(p.customParticipantId || p.id); });
  meeting.meta.on('socketConnectionUpdate', state => {
    const connected = state.state === 'connected';
    events.status(connected ? 'CALL CONNECTED' : 'RECONNECTING', connected);
  });
  meeting.self.on('roomLeft', () => events.status('CALL DISCONNECTED'));
  try {
    await meeting.join();
    const audio = clones.find(t => t.kind === 'audio'), video = clones.find(t => t.kind === 'video');
    if (audio) await meeting.self.enableAudio(audio);
    if (video) await meeting.self.enableVideo(video);
    for (const p of meeting.participants.joined.toArray()) add(p);
    events.status('CALL CONNECTED', true);
    return {
      disconnect: async () => { removers.forEach(remove => remove()); await meeting.leave(); clones.forEach(t => t.stop()); },
      // Muting cloned tracks preserves recorder ownership of the source tracks.
      mute: (kind, muted) => { clones.filter(t => t.kind === kind).forEach(t => { t.enabled = !muted; }); },
    };
  } catch (error) { removers.forEach(remove => remove()); await meeting.leave().catch(() => {}); clones.forEach(t => t.stop()); throw error; }
}
