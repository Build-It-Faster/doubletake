import { Room, RoomEvent, Track, type RemoteTrack, type RemoteParticipant } from 'livekit-client';
import { api, clockOffset, roomPath } from './api';
import { localDB, recoverInterrupted, forgetRecording, type Identity } from './local';
import { LocalRecorder } from './recorder';
import { Uploader } from './uploader';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, visible = true) => { $(id).hidden = !visible; };
const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const size = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
function notice(message: string, good = false) {
  clearTimeout(noticeTimer);
  $('notice').textContent = message; $('notice').classList.toggle('good', good); show('notice');
  if (good) noticeTimer = setTimeout(() => show('notice', false), 6000);
}
const error = (e: unknown) => notice(e instanceof Error ? e.message : String(e));
const input = (id: string) => ($<HTMLInputElement>(id)).value;
const roomId = location.pathname.match(/^\/studio\/([a-f0-9-]+)$/)?.[1];
let identity: Identity | undefined;
let localStream: MediaStream | undefined;
let call: Room | undefined;
let offset = 0;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
let latestRoom: any;
let transition = false;
let joined = false;
let connecting = false;
let localStoppedTake = 0;
let recordingStart = 0;
let lastRoomResponse = 0;
let localRefreshRunning = false;
let localRefreshPending = false;
const recorder = new LocalRecorder(error, () => { void refreshLocal(); });
const uploader = new Uploader(message => { if (message) $('upload-state').textContent = message; void refreshLocal(); });

async function guarded(button: HTMLButtonElement, action: () => Promise<void>) {
  button.disabled = true;
  try { await action(); } catch (e) { error(e); } finally { button.disabled = false; }
}
function auth() { if (!identity) throw new Error('Enter the studio first.'); return identity; }
function download(url: string) { const a = document.createElement('a'); a.href = url; a.rel = 'noreferrer'; document.body.append(a); a.click(); a.remove(); }
function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 60000);
}
async function hostLink(id: string) {
  const { token } = await api(`/rooms/${id}/host-link`, { method: 'POST', body: {} });
  location.href = `/studio/${id}#host=${encodeURIComponent(token)}`;
}
async function loadRooms() {
  const rooms = await api<any[]>('/rooms');
  $('room-count').textContent = String(rooms.length);
  $('room-list').innerHTML = rooms.length ? rooms.map(r => `<article class="room-row"><span class="room-icon">Ⅱ</span><div class="room-info"><h3>${escape(r.name)}</h3><p>${escape(new Date(r.created).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }))} · ${r.take} take${r.take === 1 ? '' : 's'} ${r.recording ? '· recording' : ''}</p></div><button class="secondary" data-open="${r.id}">Open studio ↗</button></article>`).join('') : '<p class="hint">Your first conversation starts above.</p>';
}
async function home() {
  show('home');
  const config = await api('/config');
  show('login-form', !config.authenticated); show('create-form', config.authenticated); show('logout', config.authenticated);
  if (!config.passwordConfigured) $('login-hint').textContent = 'Setup needed: run bun scripts/setup.ts in the project directory.';
  if (config.authenticated) await loadRooms();
}
$('login-form').addEventListener('submit', event => {
  event.preventDefault();
  void guarded($<HTMLButtonElement>('login-form').querySelector('button')!, async () => {
    await api('/login', { method: 'POST', body: { password: input('password') } });
    $<HTMLInputElement>('password').value = ''; await home();
  });
});
$('logout').onclick = () => void api('/logout', { method: 'POST', body: {} }).then(() => location.reload()).catch(error);
$('create-form').addEventListener('submit', event => {
  event.preventDefault();
  void guarded($('create-form').querySelector('button')!, async () => {
    const room = await api('/rooms', { method: 'POST', body: { name: input('room-name') } });
    location.href = `/studio/${room.id}#host=${encodeURIComponent(room.hostToken)}`;
  });
});
$('room-list').onclick = event => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-open]');
  if (button) void guarded(button, () => hostLink(button.dataset.open!));
};

async function devices() {
  if (!navigator.mediaDevices) throw new Error('Camera access needs HTTPS (or localhost). Use the HTTPS VPS address.');
  const available = await navigator.mediaDevices.enumerateDevices();
  for (const d of available) {
    const target = d.kind === 'videoinput' ? 'camera' : d.kind === 'audioinput' ? 'microphone' : '';
    if (!target || !d.deviceId) continue;
    const select = $<HTMLSelectElement>(target);
    if ([...select.options].some(o => o.value === d.deviceId)) continue;
    select.add(new Option(d.label || `${target} ${select.options.length}`, d.deviceId));
  }
}
function tile(id: string, name: string, self = false) {
  let element = document.getElementById(`tile-${id}`);
  if (!element) {
    element = document.createElement('div'); element.id = `tile-${id}`; element.className = `video-tile${self ? ' self' : ''}`;
    const avatar = document.createElement('span'); avatar.className = 'avatar'; avatar.textContent = name.charAt(0).toUpperCase();
    const label = document.createElement('span'); label.className = 'name'; label.textContent = `${name}${self ? ' (you)' : ''}`;
    element.append(avatar, label); $('videos').append(element);
  }
  return element;
}
function attach(track: RemoteTrack, participant: RemoteParticipant) {
  const element = tile(participant.identity, participant.name || 'Guest');
  const media = track.attach(); media.autoplay = true;
  if (media instanceof HTMLVideoElement) media.playsInline = true;
  element.append(media);
  void media.play().catch(() => notice('Click inside the studio to enable guest audio.'));
}
function callStatus(text: string, live = false) {
  $('call-state').textContent = text; $('call-state').classList.toggle('live', live); show('reconnect', joined && !live);
}
async function connectCall(token: string, url: string) {
  if (connecting) return;
  connecting = true;
  try {
    await call?.disconnect();
    const room = new Room({ adaptiveStream: true, dynacast: true, publishDefaults: { simulcast: false, videoEncoding: { maxBitrate: 1000000, maxFramerate: 24 }, stopMicTrackOnMute: false } });
    call = room;
    room.on(RoomEvent.TrackSubscribed, (track, _publication, participant) => attach(track, participant));
    room.on(RoomEvent.TrackUnsubscribed, track => track.detach().forEach(e => e.remove()));
    room.on(RoomEvent.ParticipantConnected, p => tile(p.identity, p.name || 'Guest'));
    room.on(RoomEvent.ParticipantDisconnected, p => document.getElementById(`tile-${p.identity}`)?.remove());
    room.on(RoomEvent.Reconnecting, () => callStatus('RECONNECTING'));
    room.on(RoomEvent.Reconnected, () => callStatus('CALL CONNECTED', true));
    room.on(RoomEvent.Disconnected, () => callStatus('CALL DISCONNECTED'));
    callStatus('CONNECTING');
    await room.connect(url, token, { websocketTimeout: 5000, peerConnectionTimeout: 10000 });
    if (!joined || call !== room) { await room.disconnect(); return; }
    for (const track of localStream!.getTracks()) {
      await room.localParticipant.publishTrack(track.clone(), { source: track.kind === 'video' ? Track.Source.Camera : Track.Source.Microphone });
    }
    for (const p of room.remoteParticipants.values()) tile(p.identity, p.name || 'Guest');
    callStatus('CALL CONNECTED', true);
  } finally { connecting = false; }
}
$('join-form').addEventListener('submit', event => {
  event.preventDefault();
  void guarded($('join-button'), async () => {
    if (!roomId) return;
    if (!navigator.mediaDevices) throw new Error('Open this studio over HTTPS (or localhost) to use the camera.');
    if (!window.MediaRecorder || !window.AudioWorkletNode) throw new Error('Use a current desktop Chrome or Edge browser.');
    await navigator.storage.persist?.();
    const estimate = await navigator.storage.estimate();
    if (estimate.quota && estimate.quota - (estimate.usage || 0) < 500e6) throw new Error('Less than 500 MB of browser storage is available. Free space before recording.');
    const db = await localDB;
    const existing = await db.get('identities', roomId);
    const fragment = new URLSearchParams(location.hash.slice(1));
    const capability = fragment.get('host') || fragment.get('join') || undefined;
    const result = await api(`/rooms/${roomId}/join`, { method: 'POST', body: { name: input('display-name'), capability, resume: existing ? { participantId: existing.participantId, token: existing.token } : undefined } });
    const nextIdentity: Identity = { room: roomId, participantId: result.participantId, token: result.token, name: result.name, isHost: result.isHost, roomName: result.roomName };
    await db.put('identities', nextIdentity);
    const camera = input('camera'), mic = input('microphone');
    try {
      localStream = await navigator.mediaDevices.getUserMedia({ video: camera === 'none' ? false : { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 }, ...(camera ? { deviceId: { exact: camera } } : {}) }, audio: { sampleRate: { ideal: 48000 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, ...(mic ? { deviceId: { exact: mic } } : {}) } });
      identity = nextIdentity;
      await db.put('identities', identity);
      offset = await clockOffset();
      joined = true;
      history.replaceState(null, '', location.pathname);
      $('studio-name').textContent = identity.roomName;
      show('greenroom', false); show('in-studio'); show('invite', identity.isHost); show('record', identity.isHost); show('guest-control', !identity.isHost); show('camera-toggle', camera !== 'none');
      const ownTile = tile(identity.participantId, identity.name, true);
      const video = document.createElement('video'); video.autoplay = true; video.playsInline = true; video.muted = true; video.srcObject = localStream; ownTile.append(video);
      const settings = localStream.getVideoTracks()[0]?.getSettings();
      $('capture-detail').textContent = settings ? `${settings.width} × ${settings.height}` : 'Audio only';
      lastRoomResponse = Date.now();
      void poll();
      try { await connectCall(result.livekitToken, result.livekitUrl); }
      catch { callStatus('LOCAL MODE'); notice('The call server is unavailable. Local recording and uploads still work. Start LiveKit, then use Reconnect call for guests.'); }
    } catch (e) {
      if (!joined) { localStream?.getTracks().forEach(t => t.stop()); localStream = undefined; }
      throw e;
    }
  });
});
$('reconnect').onclick = () => void guarded($('reconnect'), async () => {
  const i = auth();
  const result = await api(`${roomPath(i)}/join`, { method: 'POST', body: { name: i.name, resume: { participantId: i.participantId, token: i.token } } });
  await connectCall(result.livekitToken, result.livekitUrl);
});
$('invite').onclick = () => void guarded($('invite'), async () => {
  const i = auth();
  const { token } = await api(`${roomPath(i)}/invite`, { method: 'POST', identity: i, body: {} });
  const url = `${location.origin}/studio/${i.room}#join=${token}`;
  // This rotates the invitation; joined participants retain their own credentials.
  await navigator.clipboard.writeText(url);
  notice('Guest invitation copied. It replaces the previous unused invitation.', true);
});
$('record').onclick = () => void guarded($('record'), async () => {
  const i = auth();
  await api(`${roomPath(i)}/control`, { method: 'POST', identity: i, body: { action: latestRoom?.recording ? 'stop' : 'start' } });
  void poll();
});
$('local-stop').onclick = () => void guarded($('local-stop'), async () => {
  localStoppedTake = recorder.take;
  await recorder.stop(offset);
  updateRecorderUI();
  notice('Your local recording stopped. Other participants continue until the host stops the take.', true);
});
$('mic-toggle').onclick = () => {
  const track = localStream?.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  for (const pub of call?.localParticipant.audioTrackPublications.values() || []) if (pub.track) pub.track.mediaStreamTrack.enabled = track.enabled;
  $('mic-toggle').textContent = track.enabled ? 'Mute everywhere' : 'Unmute everywhere';
};
$('camera-toggle').onclick = () => {
  const track = localStream?.getVideoTracks()[0]; if (!track) return;
  track.enabled = !track.enabled;
  for (const pub of call?.localParticipant.videoTrackPublications.values() || []) if (pub.track) pub.track.mediaStreamTrack.enabled = track.enabled;
  $('camera-toggle').textContent = track.enabled ? 'Camera off' : 'Camera on';
};
$('leave').onclick = () => void guarded($('leave'), async () => {
  if (recorder.active && !confirm('Stop your local recording and leave? Keep this tab open afterwards until uploads finish.')) return;
  if (identity?.isHost && latestRoom?.recording) {
    try { await api(`${roomPath(identity)}/control`, { method: 'POST', identity, body: { action: 'stop' } }); }
    catch { notice('Could not stop the room remotely. Other participants may still be recording.'); }
  }
  await recorder.stop(offset);
  joined = false; clearTimeout(pollTimer);
  await call?.disconnect();
  localStream?.getTracks().forEach(t => t.stop()); localStream = undefined;
  $('videos').replaceChildren(); show('greenroom'); show('in-studio', false); show('invite', false);
  callStatus('LEFT STUDIO'); await refreshLocal();
});
let polling = false;
async function poll() {
  if (!joined || !identity || polling) return;
  clearTimeout(pollTimer); polling = true;
  try {
    const i = identity;
    await api(`${roomPath(i)}/heartbeat`, { method: 'POST', identity: i, body: {} });
    const state = await api(roomPath(i), { identity: i });
    latestRoom = state; lastRoomResponse = Date.now();
    renderTracks(state.recordings);
    if (!transition) {
      transition = true;
      try {
        if (recorder.active && (!state.recording || recorder.take !== state.take)) await recorder.stop(offset);
        if (state.recording && !recorder.active && localStoppedTake !== state.take && localStream) {
          const delay = state.started - (performance.timeOrigin + performance.now() + offset);
          if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
          // Recheck control after the scheduled wait; the host may have canceled.
          const current = await api(roomPath(i), { identity: i });
          if (joined && localStream && current.recording && current.take === state.take) {
            await recorder.start(localStream, i, state.take, offset);
            recordingStart = Date.now();
          }
        }
      } catch (e) { localStoppedTake = state.take; error(e); await recorder.stop(offset); }
      finally { transition = false; }
    }
    updateRecorderUI();
  } catch {
    $('upload-state').textContent = 'Studio connection interrupted. Local capture continues; host controls resume on reconnect.';
  } finally {
    polling = false;
    if (joined) pollTimer = setTimeout(() => void poll(), 800);
  }
}
function updateRecorderUI() {
  const active = recorder.active;
  $('record-state').classList.toggle('active', active);
  $('record-state').querySelector('span')!.textContent = active ? 'Recording on this device' : latestRoom?.recording ? 'Local recorder stopped' : 'Ready when you are';
  $('take-label').textContent = latestRoom?.take ? `Take ${latestRoom.take} · ${active ? 'capturing original tracks' : latestRoom.recording ? 'room recording' : 'ready for another take'}` : 'Your next good take starts here.';
  $('record').textContent = latestRoom?.recording ? '■ Stop recording' : '● Start recording';
  $('record').setAttribute('aria-label', latestRoom?.recording ? 'Stop recording' : 'Start recording');
  $('record').classList.toggle('stop', !!latestRoom?.recording);
  show('local-stop', active);
  $('videos').classList.toggle('recording-ring', active);
}
let renderedTracks = '';
function renderTracks(recordings: any[]) {
  const html = recordings.length ? recordings.map(r => `<article class="track-row"><span class="track-type">${r.kind === 'pcm' ? 'WAV' : 'A/V'}</span><div class="track-info"><strong>${escape(r.name)} <span class="muted">/ Take ${r.take}</span></strong><small>${size(r.bytes)} · ${r.uploaded}${r.expected === null ? '' : ` / ${r.expected}`} chunks${r.kind === 'pcm' ? ` · ${r.sample_rate / 1000} kHz / 16-bit / mono` : ''}${r.interrupted ? ' · interrupted capture; inspect playback' : ''}</small></div><span class="track-status ${r.status === 'complete' ? 'complete' : ''}">${escape(r.status)}</span><div class="track-actions">${r.status === 'complete' ? `<button class="text-button" data-download="${r.id}">Download ↗</button>${r.kind === 'av' ? `<button class="text-button" data-finalize="${r.id}">Finalize MKV ↗</button>` : ''}` : ''}</div></article>`).join('') : '<p class="hint">Separate video and WAV tracks will appear here.</p>';
  if (html !== renderedTracks) { $('tracks').innerHTML = html; renderedTracks = html; }
}
$('tracks').onclick = event => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-download],[data-finalize]');
  if (!button) return;
  void guarded(button, async () => {
    const i = auth(), rec = button.dataset.download || button.dataset.finalize;
    const result = await api(`${roomPath(i)}/recordings/${rec}/download`, { method: 'POST', identity: i, body: { finalized: !!button.dataset.finalize } });
    if (result.url) { download(result.url); return; }
    let status = result.job;
    notice('Finalizing the container on the server. Your original is unchanged.', true);
    while (status.status !== 'complete') {
      if (status.status === 'failed') throw new Error(status.error);
      await new Promise(resolve => setTimeout(resolve, 1500));
      status = await api(`${roomPath(i)}/exports/${result.job.id}`, { identity: i });
    }
    if (!status.url) status = await api(`${roomPath(i)}/exports/${result.job.id}`, { identity: i });
    download(status.url);
  });
};
$('manifest').onclick = () => void guarded($('manifest'), async () => {
  const i = auth(); const manifest = await api(`${roomPath(i)}/manifest`, { identity: i });
  downloadBlob(new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }), 'timing-manifest.json');
});
async function refreshLocal() {
  if (localRefreshRunning) { localRefreshPending = true; return; }
  localRefreshRunning = true;
  try {
    const db = await localDB;
    const recordings = await db.getAll('recordings');
    let total = 0, pending = 0;
    const rows: string[] = [];
    for (const r of recordings) {
      const bytes = r.bytes || 0, unuploaded = Math.max(0, bytes - (r.uploadedBytes || 0));
      total += bytes; pending += unuploaded;
      rows.push(`<article class="recovery-row"><span class="track-type">${r.kind === 'pcm' ? 'WAV' : 'A/V'}</span><div class="track-info"><strong>${escape(r.identity.roomName)} / ${escape(r.identity.name)} / Take ${r.take}</strong><small>${size(bytes)} · ${r.synced ? 'verified in bucket' : r.stopped === null ? 'recording locally' : 'upload pending'}${r.interrupted ? ' · interrupted; playback may need repair' : ''}</small></div><div class="track-actions">${r.stopped !== null && r.expected ? `<button class="text-button" data-local="${r.id}">Save local ↗</button>` : ''}${r.synced ? `<button class="text-button danger" data-forget="${r.id}">Remove copy</button>` : ''}</div></article>`);
    }
    $('upload-transport').textContent = uploader.transport;
    $('local-bytes').textContent = size(total); $('pending-bytes').textContent = size(pending);
    if (!pending && recordings.every(r => r.synced || !r.expected)) $('upload-state').textContent = 'All saved chunks are verified in your bucket.';
    else if (pending && navigator.onLine) $('upload-state').textContent = 'Uploading in the background. Keep this tab open until finished.';
    show('recovery', recordings.length > 0);
    const html = rows.join(''); if ($('recovery-list').innerHTML !== html) $('recovery-list').innerHTML = html;
  } catch (e) { error(e); }
  finally { localRefreshRunning = false; if (localRefreshPending) { localRefreshPending = false; setTimeout(() => void refreshLocal(), 250); } }
}
$('retry').onclick = () => { void uploader.tick(); notice('Retrying outstanding uploads.', true); };
$('recovery-list').onclick = event => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-local],[data-forget]');
  if (!button) return;
  void guarded(button, async () => {
    const db = await localDB;
    const id = button.dataset.local || button.dataset.forget!;
    const rec = await db.get('recordings', id); if (!rec) return;
    if (button.dataset.forget) {
      if (!rec.synced || !confirm('Remove this browser copy? Check your cloud download first.')) return;
      await forgetRecording(id); await refreshLocal(); return;
    }
    const keys = await db.getAllKeysFromIndex('chunks', 'recording', id);
    const chunks: Blob[] = [];
    for (const key of keys) { const c = await db.get('chunks', key); if (c) chunks.push(c.blob); }
    let blob = new Blob(chunks, { type: rec.mime });
    if (rec.kind === 'pcm') {
      const header = new ArrayBuffer(44), view = new DataView(header);
      const str = (start: number, value: string) => [...value].forEach((c, i) => view.setUint8(start + i, c.charCodeAt(0)));
      if (blob.size > 0xffffffff - 36) throw new Error('WAV exceeds 4 GiB; export a shorter take.');
      str(0, 'RIFF'); view.setUint32(4, 36 + blob.size, true); str(8, 'WAVEfmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rec.sampleRate!, true); view.setUint32(28, rec.sampleRate! * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); str(36, 'data'); view.setUint32(40, blob.size, true);
      blob = new Blob([header, blob], { type: 'audio/wav' });
    }
    downloadBlob(blob, `take-${rec.take}-${rec.kind}.${rec.kind === 'pcm' ? 'wav' : rec.mime.split('/')[1]}`);
  });
};
window.addEventListener('online', () => { void uploader.tick(); if (joined) void poll(); });
window.addEventListener('beforeunload', event => { if (recorder.active) { event.preventDefault(); event.returnValue = ''; } });
document.addEventListener('click', () => { document.querySelectorAll('audio').forEach(a => { void a.play().catch(() => {}); }); });
setInterval(() => {
  if (recorder.active) { const secs = Math.floor((Date.now() - recordingStart) / 1000); $('timer').textContent = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`; }
  if (joined && recorder.active && Date.now() - lastRoomResponse > 10000) $('upload-state').textContent = 'Host connection lost. Recording continues locally. Use Stop my recording if the session is over.';
}, 1000);
async function boot() {
  await recoverInterrupted(new Set());
  uploader.start(); await refreshLocal();
  if (roomId) {
    show('studio');
    const saved = await (await localDB).get('identities', roomId);
    if (saved) { $<HTMLInputElement>('display-name').value = saved.name; $('studio-name').textContent = saved.roomName; }
    await devices();
    navigator.mediaDevices.addEventListener('devicechange', () => void devices().catch(error));
  } else await home();
}
// One recorder/uploader per browser profile. A second tab must not finalize an active first tab's files.
if (navigator.locks) {
  void navigator.locks.request('doubletake-studio', { ifAvailable: true }, async lock => {
    if (!lock) { notice('Doubletake is already open in another tab. Close it, then reload this tab.'); return; }
    await boot().catch(error);
    await new Promise<void>(() => {});
  });
} else notice('This POC needs browser Web Locks for safe local recovery. Use current desktop Chrome or Edge.');
