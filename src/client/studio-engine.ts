import { homeURL, assetURL, studioURL, currentStudio, currentView } from './navigation';
import { api, roomPath } from './api';
import { BucketWorkspace } from './bucket/workspace';
import { bucketSession, setBucketSession, restoreBucketInvite } from './bucket/session';
import { availableRecordingBytes, localDB, localWorkspace, recoverInterrupted, forgetRecording, type Identity, type LocalRecording } from './local';
import { LocalRecorder } from './recorder';
import { Uploader } from './uploader';
import { captureErrorMessage, DevicePreview } from './devices';
import { RecordingPlayback } from './playback';
import { localRecordingBlob, saveLocalRecording } from './download';
import { connectStudioCall, type StudioCall } from './call';
import { takeAssets, assetState, type ServerRecording } from './takes';
import { initialSnapshot, size, type Action, type Snapshot } from './studio-model';
import { ZodError } from 'zod';

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => element<HTMLInputElement>(id).value;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
type StudioRoom = {
  name: string; canManage: boolean; closed: number; recording: number; take: number; started: number | null;
  takes: { take: number }[]; recordings: ServerRecording[];
  participants: { id: string; name: string; is_host: number; heartbeat: number; ready: number; recording_take: number | null; detail: string }[];
};

/** Imperative boundary: owns media, bucket capabilities, timers and local IO.
 * Normal DOM and events belong to Foldkit; only native media islands live here.
 */
export function createStudioEngine(emit: (snapshot: Snapshot) => void) {
  let state = initialSnapshot, disposed = false, started = false;
  let roomId = currentStudio(), identity: Identity | undefined, reviewIdentity: Identity | undefined;
  let room: StudioRoom | undefined, recordings: LocalRecording[] = [], call: StudioCall | undefined, stream: MediaStream | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined, noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let callController: AbortController | undefined;
  let focusFrame = 0;
  let polling = false, connecting = false, transitioning = false, refreshing = false, refreshAgain = false;
  let transitionDone = Promise.resolve(), finishTransition = () => {};
  let captureError = '', stoppedTake = 0, recordingStart = 0, lastResponse = 0;
  let freeBytes: number | undefined, persistent = false, wakeLock: WakeLockSentinel | undefined;
  const lifecycle = new AbortController(), timers: ReturnType<typeof setInterval>[] = [];
  const patch = (update: Partial<Snapshot>) => { if (!disposed) { state = { ...state, ...update }; emit(state); } };
  const focusPage = (id: string) => {
    cancelAnimationFrame(focusFrame);
    focusFrame = requestAnimationFrame(() => { if (!disposed) { document.getElementById(id)?.focus({ preventScroll: true }); window.scrollTo(0, 0); } });
  };
  const notice = (text: string, good = false) => {
    clearTimeout(noticeTimer); patch({ notice: text, goodNotice: good });
    if (good) noticeTimer = setTimeout(() => patch({ notice: '' }), 6000);
  };
  const failure = (text: string) => { captureError = text; notice(text); };
  const preview = new DevicePreview(element('preview-video'), element('mic-meter'), element('preview-label'));
  const playback = new RecordingPlayback(element('recording-playback'));
  const recorder = new LocalRecorder(failure, () => { void refreshLocal(); });
  const uploader = new Uploader(() => { void refreshLocal(); });
  const auth = () => { if (!identity) throw new Error('Enter the studio first.'); return identity; };
  const base = () => `/rooms/${roomId}`;
  const sessionIdentity = () => identity || reviewIdentity;

  function syncRoom() {
    const now = Date.now();
    patch({ roomName: room?.name || state.roomName, canManage: room?.canManage === true, closed: !!room?.closed,
      roomRecording: !!room?.recording, recording: recorder.active, take: room?.take || 0,
      canRecord: !!room?.canManage && !room?.closed && (!!room.recording || !room.participants.some(p => p.heartbeat > now - 15000 && !p.ready)),
      people: (room?.participants || []).filter(p => p.heartbeat > now - 15000 || room?.take && p.recording_take === room.take).map(p => {
        let error = '';
        try { const detail = JSON.parse(p.detail || '{}'); if (typeof detail?.error === 'string') error = detail.error; } catch { /* Untrusted profile. */ }
        return { id: p.id, name: p.name, host: !!p.is_host, error, status: p.heartbeat <= now - 15000 ? 'Disconnected' : p.recording_take ? `Recording take ${p.recording_take}` : p.ready ? room?.recording && now > (room.started || 0) + 5000 ? 'Not recording' : 'Ready' : 'Checking devices' };
      }),
    });
    syncAssets();
  }
  function syncAssets() {
    const assets = takeAssets(room?.recordings || [], recordings.filter(r => r.room === roomId));
    patch({ takes: [...new Set<number>([...(room?.takes || []).map(t => t.take), ...assets.map(r => r.take)])].sort((a, b) => b - a),
      assets: assets.map(r => ({ id: r.id, participant: r.participant, name: r.name, take: r.take, kind: r.kind === 'pcm' ? 'WAV' : r.mime.startsWith('video/') ? 'Video' : 'Audio',
        status: assetState(r), detail: r.local ? `${size(r.bytes)} saved on this device · ${size(Math.max(0, r.bytes - r.uploadedBytes))} awaiting upload` : 'Uploaded original',
        local: !!r.local && r.local.stopped !== null && r.local.expected > 0,
        cloud: r.server?.status === 'complete' && (room?.canManage === true || r.participant === sessionIdentity()?.participantId),
      })),
    });
  }
  async function refreshLocal() {
    if (disposed) return;
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true;
    try {
      recordings = (await (await localDB).getAll('recordings')).filter(recording => recording.identity.workspace !== localWorkspace);
      const total = recordings.reduce((sum, r) => sum + r.bytes, 0);
      const pending = recordings.reduce((sum, r) => sum + Math.max(0, r.bytes - r.uploadedBytes), 0);
      const percent = total ? Math.min(100, Math.floor((total - pending) / total * 100)) : 0;
      const finalizing = recordings.some(r => r.stopped !== null && !r.synced), interrupted = recordings.filter(r => r.interrupted).length;
      const workspace = bucketSession();
      const guest = workspace?.guest;
      const waiting = recordings.filter(r => !r.synced && (r.bytes > r.uploadedBytes || r.stopped !== null) &&
        (!workspace || r.identity.workspace !== workspace.id || guest && (guest.expires <= Date.now() || r.room !== guest.room || r.identity.participantId !== guest.participant)));
      const hasUploads = pending > 0 || finalizing;
      let uploadState = total ? 'Upload complete' : recordings.length ? 'No media saved' : 'This device is ready';
      let uploadStatus = 'All saved chunks are verified in your bucket.';
      if (hasUploads && !navigator.onLine) {
        uploadState = 'Waiting for internet';
        uploadStatus = 'Reconnect to the internet to resume uploads. You can preview and save local copies below.';
      } else if (waiting.length) {
        uploadState = 'Waiting for bucket access';
        const help: string[] = [];
        if (waiting.some(r => r.identity.workspace && r.identity.isHost)) help.push('Reconnect the recording’s bucket.');
        if (waiting.some(r => r.identity.workspace && !r.identity.isHost)) help.push('Reopen the original guest invite, or ask the host for a fresh invite if it expired.');
        help.push('You can preview and save local copies below.');
        uploadStatus = help.join(' ');
      } else if (hasUploads && uploader.paused) {
        uploadState = 'Uploads paused';
        uploadStatus = 'Uploads paused. Local capture continues; resume before leaving.';
      } else if (hasUploads) {
        uploadState = uploader.lastError ? 'Waiting to retry' : pending ? 'Uploading' : 'Confirming uploads';
        uploadStatus = uploader.lastError || 'Uploading in the background. Keep this tab open until finished.';
      }
      patch({ total, pending, percent, paused: uploader.paused, recording: recorder.active,
        deviceStatus: `${recorder.active ? 'Recording locally' : uploadState}${pending ? ` · ${size(pending)} waiting to upload` : ''}${!recorder.active && interrupted ? ` · ${interrupted} interrupted captures` : ''}`,
        uploadStatus,
        saved: recordings.map(r => ({ id: r.id, title: `${r.identity.roomName} / ${r.identity.name} / Take ${r.take}`, kind: r.kind === 'pcm' ? 'WAV' : 'A/V',
          detail: `${size(r.uploadedBytes)} / ${size(r.bytes)} uploaded · ${r.synced ? r.expected ? 'verified in bucket' : 'no media saved' : r.stopped === null ? 'recording locally' : 'upload pending'}${r.interrupted ? ' · interrupted; playback may need repair' : ''}`,
          percent: r.bytes ? Math.min(100, Math.floor(r.uploadedBytes / r.bytes * 100)) : 0, playable: r.stopped !== null && r.expected > 0, synced: r.synced })),
      });
      syncAssets();
    } catch (error) { notice(message(error)); }
    finally { refreshing = false; if (refreshAgain) { refreshAgain = false; void refreshLocal(); } }
  }
  async function storage() {
    freeBytes = await availableRecordingBytes();
    persistent = await navigator.storage.persisted?.() || false;
    patch({ free: freeBytes === undefined ? 'Unknown' : size(freeBytes), storage: `${freeBytes === undefined ? 'Storage quota unknown' : `${size(freeBytes)} available`} · ${persistent ? 'persistent storage granted' : 'browser-managed storage; keep local backups'}` });
    if (state.joined && recorder.active && freeBytes !== undefined && freeBytes < 100e6) {
      failure('Local storage is almost full. Recording stopped to protect saved chunks.');
      stoppedTake = recorder.take; await recorder.stop(0, true); syncRoom();
    }
  }
  async function devices() {
    if (!navigator.mediaDevices) throw new Error('Camera access needs HTTPS or localhost.');
    const list = await navigator.mediaDevices.enumerateDevices();
    patch({ devices: list.filter(d => ['videoinput', 'audioinput'].includes(d.kind) && d.deviceId).map(d => ({ id: d.deviceId, kind: d.kind, name: d.label || d.kind })) });
  }
  async function wake() {
    if (state.joined && document.visibilityState === 'visible' && navigator.wakeLock && !wakeLock) {
      try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = undefined; }); } catch { /* Platform may decline. */ }
    }
  }
  async function loadRooms() {
    const workspace = bucketSession();
    if (!workspace || workspace.guest) return;
    if (state.sessionsState === 'idle') patch({ sessionsState: 'loading' });
    try {
      const list = await api<{ id: string; name: string; take: number; recording: number; closed: number; pending_recordings: number; complete_recordings: number }[]>('/rooms');
      if (bucketSession() !== workspace || disposed) return;
      patch({ sessionsState: 'ready', sessionError: '', sessions: list.map(r => ({ id: r.id, name: r.name, take: r.take, recording: !!r.recording, status: r.recording ? 'Recording' : r.pending_recordings ? 'Uploading' : r.complete_recordings ? 'Ready to review' : r.closed ? 'Closed' : 'Ready' })) });
    } catch { if (bucketSession() === workspace) patch({ sessionsState: 'error', sessionError: 'Could not refresh your sessions. Your bucket is still connected. Check the connection and try again.' }); }
  }
  function connectionState() {
    const workspace = bucketSession(); patch({ connected: !!workspace, host: !!workspace && !workspace.guest, bucket: workspace?.connection.bucket || '', prefix: workspace?.connection.prefix || '', resumeStudio: !!roomId });
  }
  async function home() { connectionState(); patch({ screen: 'home' }); if (state.host) await loadRooms(); }
  async function studio() {
    if (!roomId) return;
    connectionState();
    const saved = await (await localDB).get('identities', roomId);
    reviewIdentity = saved?.workspace === bucketSession()?.id ? saved : undefined;
    patch({ screen: 'studio', view: currentView(), roomName: reviewIdentity?.roomName || 'Session', reviewMessage: '' });
    // Non-secret uncontrolled form field. Never restore a provider credential.
    if (reviewIdentity) element<HTMLInputElement>('display-name').value = reviewIdentity.name;
    await devices().catch(error => notice(message(error)));
    await review();
  }
  async function review() {
    if (!roomId || state.joined || disposed) return;
    const target = roomId;
    try {
      const next = await api<StudioRoom>(base(), { identity: sessionIdentity() });
      if (target !== roomId || state.joined || disposed) return;
      room = next; patch({ reviewMessage: '' }); syncRoom();
    } catch { if (target === roomId && !state.joined) { patch({ reviewMessage: 'Showing saved local recordings. Reconnect the studio’s bucket to load uploaded tracks.' }); syncAssets(); } }
  }
  async function open(id: string, view: 'studio' | 'takes' = 'studio') {
    if (state.joined) throw new Error('Leave the studio before switching sessions.');
    roomId = id; identity = undefined; reviewIdentity = undefined; room = undefined;
    await preview.stop(); patch({ devicesReady: false, notice: '' });
    history.pushState(null, '', studioURL(id, view)); await studio(); focusPage(view === 'takes' ? 'takes-heading' : 'studio-name');
  }
  function tile(id: string, name: string, self = false) {
    let node = document.getElementById(`tile-${id}`);
    if (!node) {
      node = document.createElement('div'); node.id = `tile-${id}`; node.className = `video-tile${self ? ' self' : ''}`;
      const avatar = document.createElement('span'); avatar.className = 'avatar'; avatar.textContent = name.charAt(0).toUpperCase();
      const label = document.createElement('span'); label.className = 'name'; label.textContent = `${name}${self ? ' (you)' : ''}`;
      node.append(avatar, label); element('videos').append(node);
    }
    return node;
  }
  async function connectCall() {
    if (connecting || !stream || !identity) return;
    connecting = true;
    callController?.abort();
    const controller = new AbortController(); callController = controller;
    const i = identity, selectedStream = stream;
    try {
      await call?.disconnect(); call = undefined;
      document.querySelectorAll('.video-tile:not(.self)').forEach(node => node.remove());
      patch({ call: 'CONNECTING', callLive: false });
      const credentials = await api(`${roomPath(i)}/call`, { method: 'POST', identity: i, body: {} });
      if (!state.joined || identity !== i || stream !== selectedStream || controller.signal.aborted || disposed) return;
      const next = await connectStudioCall(credentials, selectedStream, {
        status: (label, live = false) => { if (!controller.signal.aborted) patch({ call: label, callLive: live }); }, participant: tile,
        removed: id => document.getElementById(`tile-${id}`)?.remove(), autoplay: () => notice('Click inside the studio to enable guest audio.'),
      }, i, controller.signal);
      if (!state.joined || disposed || controller.signal.aborted || identity !== i) await next.disconnect(); else call = next;
    } catch (error) { if (!controller.signal.aborted) throw error; }
    finally { if (callController === controller) connecting = false; }
  }
  async function join() {
    if (!roomId || state.joined) return;
    const target = roomId, workspace = bucketSession();
    if (!workspace) throw new Error('Reconnect the studio before joining.');
    if (!navigator.mediaDevices || !window.MediaRecorder || !window.AudioWorkletNode) throw new Error('Use current desktop Chrome or Edge over HTTPS or localhost.');
    await navigator.storage.persist?.(); await storage();
    if (freeBytes !== undefined && freeBytes < 500e6) throw new Error('Less than 500 MB of browser storage is available. Free space before recording.');
    const db = await localDB, candidate = await db.get('identities', target);
    const existing = candidate?.workspace === workspace.id ? candidate : undefined;
    const selected = await preview.acquire(input('camera'), input('microphone'));
    if (disposed || roomId !== target || bucketSession() !== workspace) { await preview.stop(); return; }
    patch({ devicesReady: true });
    const result = await api(`/rooms/${target}/join`, { method: 'POST', body: { name: input('display-name'), resume: existing ? { participantId: existing.participantId, token: existing.token } : undefined } });
    if (disposed || roomId !== target || bucketSession() !== workspace) { await preview.stop(); return; }
    const next: Identity = { workspace: workspace.id, room: target, participantId: result.participantId, token: result.token, name: result.name, isHost: result.isHost, roomName: result.roomName };
    await db.put('identities', next);
    stream = selected;
    captureError = ''; identity = next; reviewIdentity = next; stoppedTake = 0;
    for (const track of stream.getTracks()) track.addEventListener('ended', () => {
      if (!state.joined) return;
      failure(`${track.kind === 'audio' ? 'Microphone' : 'Camera'} disconnected. Rejoin to select a working device.`);
      stoppedTake = recorder.take; void recorder.stop(0, true).then(syncRoom).catch(error => notice(message(error)));
    }, { signal: lifecycle.signal });
    patch({ joined: true, roomName: next.roomName, muted: false, cameraOff: false, devicesReady: true, notice: '' });
    history.replaceState(null, '', studioURL(roomId, state.view));
    const video = document.createElement('video'); video.autoplay = true; video.playsInline = true; video.muted = true; video.srcObject = stream;
    tile(next.participantId, next.name, true).append(video); void video.play().catch(() => {});
    await wake(); void poll();
    void connectCall().catch(error => notice(`Local capture is ready; call unavailable. ${message(error)}`));
  }
  async function poll() {
    if (!state.joined || !identity || polling || disposed) return;
    polling = true; clearTimeout(pollTimer);
    try {
      const i = identity;
      await api(`${roomPath(i)}/heartbeat`, { method: 'POST', identity: i, body: { ready: !!stream && !captureError, recordingTake: recorder.active ? recorder.take : null, detail: { freeBytes, pendingBytes: state.pending, persistent, error: captureError } } });
      const next = await api<StudioRoom>(roomPath(i), { identity: i });
      if (!state.joined || disposed) return;
      room = next; lastResponse = Date.now();
      if (!transitioning) {
        transitioning = true;
        transitionDone = new Promise<void>(resolve => { finishTransition = resolve; });
        try {
          if (recorder.active && (!room.recording || recorder.take !== room.take)) await recorder.stop(0);
          if (room.recording && !captureError && !recorder.active && stoppedTake !== room.take && stream) {
            const take = room.take, delay = (room.started || 0) - (performance.timeOrigin + performance.now());
            if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
            const current = await api(roomPath(i), { identity: i });
            if (state.joined && !disposed && stream && current.recording && current.take === take) { await recorder.start(stream, i, take, 0); recordingStart = Date.now(); }
          }
        } catch (error) { stoppedTake = room.take; failure(message(error)); await recorder.stop(0, true); }
        finally { transitioning = false; finishTransition(); }
      }
      syncRoom(); await refreshLocal();
    } catch { patch({ uploadStatus: 'Studio connection interrupted. Local capture continues; host controls resume on reconnect.' }); }
    finally { polling = false; if (state.joined && !disposed) pollTimer = setTimeout(() => void poll(), 800); }
  }
  async function leave() {
    if (recorder.active && !confirm('Leave while recording? Your local recording will stop.')) return;
    const i = identity;
    if (i?.isHost && room?.recording) try { await api(`${roomPath(i)}/control`, { method: 'POST', identity: i, body: { action: 'stop' } }); } catch { /* Still save local capture. */ }
    patch({ joined: false }); clearTimeout(pollTimer); callController?.abort(); callController = undefined; connecting = false;
    await transitionDone; await recorder.stop(0); await call?.disconnect(); call = undefined;
    await preview.stop(); stream = undefined; await wakeLock?.release(); wakeLock = undefined;
    if (i) try { await api(`${roomPath(i)}/leave`, { method: 'POST', identity: i, body: {} }); } catch { /* Local leave succeeds offline. */ }
    element('videos').replaceChildren(); patch({ call: 'NOT CONNECTED', callLive: false, recording: false, devicesReady: false });
    await refreshLocal(); await review();
    if (room?.take) { patch({ view: 'takes' }); history.replaceState(null, '', studioURL(roomId!, 'takes')); focusPage('takes-heading'); }
    else focusPage('studio-name');
  }
  async function previewRecording(id: string, source?: 'local' | 'bucket') {
    const asset = takeAssets(room?.recordings || [], recordings).find(r => r.id === id);
    if (!asset) throw new Error('This recording is no longer available.');
    const local = source !== 'bucket' && asset.local && asset.local.stopped !== null && asset.local.expected > 0 ? asset.local : undefined;
    if (source === 'local' && !local) throw new Error('No playable local copy.');
    await playback.open({ title: `${asset.name} / Take ${asset.take} / ${asset.kind === 'pcm' ? 'WAV' : 'Original'}`, mime: asset.mime, source: local ? 'local' : 'bucket', interrupted: asset.interrupted,
      load: local ? () => localRecordingBlob(local) : async () => (await api(`${base()}/recordings/${id}/download`, { method: 'POST', identity: sessionIdentity(), body: { preview: true } })).url });
  }
  function download(url: string, filename?: string) {
    const a = document.createElement('a'); a.href = url; a.rel = 'noreferrer'; if (filename) a.download = filename; a.click();
  }
  async function connected(workspace: BucketWorkspace) {
    setBucketSession(workspace);
    element<HTMLFormElement>('bucket-form').reset(); element<HTMLTextAreaElement>('bucket-json').value = '';
    (document.activeElement as HTMLElement | null)?.blur();
    patch({ notice: '', sessions: [], sessionsState: 'idle', sessionError: '' });
    if (roomId) await studio(); else await home();
    focusPage(roomId ? state.view === 'takes' ? 'takes-heading' : 'studio-name' : 'sessions-heading'); void uploader.tick();
  }
  async function connectJSON(text: string, label: string) {
    if (new TextEncoder().encode(text).byteLength > 32000) throw new Error(`${label} is too large.`);
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new Error(`${label} is not valid JSON.`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must contain an object.`);
    const connection = value as Record<string, unknown>;
    const workspace = await BucketWorkspace.connect({ ...connection, turnIssuer: connection.turnIssuer || undefined });
    await connected(workspace);
  }
  async function perform(action: Action, id = '') {
    if (!started || disposed || state.busy.includes(action)) return;
    if (action === 'device') {
      const open = id ? id === 'open' : !state.deviceOpen; patch({ deviceOpen: open });
      if (!id && open) {
        cancelAnimationFrame(focusFrame);
        focusFrame = requestAnimationFrame(() => { if (!disposed) { const panel = document.getElementById('device-status'); panel?.querySelector('summary')?.focus({ preventScroll: true }); panel?.scrollIntoView({ block: 'start' }); } });
      }
      return;
    }
    if (['connect', 'file', 'paste', 'disconnect'].includes(action) && state.busy.some(item => ['connect', 'file', 'paste', 'disconnect'].includes(item))) return;
    if (['join', 'preview', 'devices'].includes(action) && state.busy.some(item => ['join', 'preview', 'devices'].includes(item))) return;
    patch({ busy: [...state.busy, action] });
    try {
      switch (action) {
        case 'connect': {
          const workspace = await BucketWorkspace.connect({ accountId: input('bucket-account').trim(), bucket: input('bucket-name').trim(), prefix: input('bucket-prefix').trim(), accessKeyId: input('bucket-access').trim(), secretAccessKey: input('bucket-secret').trim(), sessionToken: input('bucket-token').trim() || undefined, turnIssuer: input('turn-issuer').trim() || input('turn-token').trim() ? { url: input('turn-issuer').trim(), token: input('turn-token').trim() } : undefined });
          await connected(workspace); break;
        }
        case 'file': {
          const field = element<HTMLInputElement>('bucket-file'), file = field.files?.[0]; if (!file) break;
          try {
            if (file.size > 32000) throw new Error('Connection file is too large.');
            await connectJSON(await file.text(), 'Connection file');
          } finally { field.value = ''; } break;
        }
        case 'paste': await connectJSON(element<HTMLTextAreaElement>('bucket-json').value, 'Connection JSON'); break;
        case 'disconnect': if (state.joined) throw new Error('Leave the studio before disconnecting.'); await preview.stop(); setBucketSession(); room = undefined; identity = undefined; reviewIdentity = undefined; patch({ sessions: [], sessionsState: 'idle', devicesReady: false, canManage: false, notice: '' }); await home(); focusPage('connect-heading'); break;
        case 'create': { const result = await api('/rooms', { method: 'POST', body: { name: input('room-name') } }); await open(result.id); break; }
        case 'open': await open(id); break;
        case 'review-open': await open(id, 'takes'); break;
        case 'refresh-sessions': await loadRooms(); break;
        case 'home': if (state.joined) throw new Error('Leave the studio before switching sessions.'); if (bucketSession()?.guest && roomId) { patch({ screen: 'studio' }); focusPage('studio-name'); break; } await preview.stop(); roomId = undefined; room = undefined; identity = undefined; reviewIdentity = undefined; patch({ devicesReady: false, notice: '' }); history.pushState(null, '', homeURL()); await home(); focusPage(state.connected ? 'sessions-heading' : 'connect-heading'); break;
        case 'studio': case 'takes': patch({ view: action }); history.pushState(null, '', studioURL(roomId!, action)); if (action === 'takes') await review(); break;
        case 'preview': await preview.acquire(input('camera'), input('microphone')); patch({ devicesReady: true }); await devices(); await navigator.storage.persist?.(); await storage(); break;
        case 'devices': if (preview.stream && !state.joined) { patch({ devicesReady: false }); await preview.acquire(input('camera'), input('microphone')); patch({ devicesReady: true }); } break;
        case 'join': await join(); break;
        case 'invite': { const result = await api(`${base()}/invite`, { method: 'POST', identity: sessionIdentity(), body: {} }); await navigator.clipboard.writeText(new URL(studioURL(roomId!, 'studio', `bucket=${encodeURIComponent(result.bucketInvite)}`), location.href).href); notice(`Guest invite copied. ${result.relayWarning || 'Send it privately. Access expires in 24 hours.'}`, true); break; }
        case 'closed': await api(`${base()}/closed`, { method: 'POST', identity: sessionIdentity(), body: { closed: !room?.closed } }); if (state.joined) await poll(); else await review(); break;
        case 'record': await api(`${roomPath(auth())}/control`, { method: 'POST', identity: auth(), body: { action: room?.recording ? 'stop' : 'start' } }); await poll(); break;
        case 'stop': stoppedTake = recorder.take; await recorder.stop(0); syncRoom(); break;
        case 'mute': case 'camera': {
          const kind = action === 'mute' ? 'audio' : 'video', muted = action === 'mute' ? !state.muted : !state.cameraOff;
          stream?.getTracks().filter(t => t.kind === kind).forEach(t => { t.enabled = !muted; }); call?.mute(kind, muted);
          patch(action === 'mute' ? { muted } : { cameraOff: muted }); break;
        }
        case 'reconnect': await connectCall(); break;
        case 'leave': await leave(); break;
        case 'pause': uploader.setPaused(!uploader.paused); await refreshLocal(); break;
        case 'retry': uploader.setPaused(false); void uploader.tick(); notice('Retrying outstanding uploads.', true); break;
        case 'dismiss': clearTimeout(noticeTimer); patch({ notice: '' }); break;
        case 'manifest': { const manifest = await api(`${base()}/manifest`, { identity: sessionIdentity() }); const url = URL.createObjectURL(new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' })); download(url, 'timing-manifest.json'); setTimeout(() => URL.revokeObjectURL(url), 60000); break; }
        case 'play': await previewRecording(id); break;
        case 'local-play': await previewRecording(id, 'local'); break;
        case 'cloud-play': await previewRecording(id, 'bucket'); break;
        case 'save': { const rec = await (await localDB).get('recordings', id); if (rec) await saveLocalRecording(rec); break; }
        case 'download': { const result = await api(`${base()}/recordings/${id}/download`, { method: 'POST', identity: sessionIdentity(), body: {} }); download(result.url); break; }
        case 'forget': { const rec = await (await localDB).get('recordings', id); if (rec?.synced && confirm('Remove this browser copy? Check your cloud download first.')) { await forgetRecording(id); await refreshLocal(); } break; }
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        const deviceAction = ['preview', 'devices', 'join'].includes(action);
        if (deviceAction) patch({ devicesReady: !!preview.stream });
        const labels: Record<string, string> = { accountId: 'Cloudflare account ID', bucket: 'R2 bucket name', prefix: 'studio folder', accessKeyId: 'R2 access key ID', secretAccessKey: 'R2 secret access key', sessionToken: 'session token', turnIssuer: 'TURN relay details' };
        notice(error instanceof ZodError ? `Check your ${labels[String(error.issues[0]?.path[0])] || 'connection details'}. Use the complete connection JSON exported by OpenTofu, or check the manual fields.` : deviceAction ? captureErrorMessage(error) : message(error));
        if (!state.joined) focusPage('notice');
      }
    }
    finally { patch({ busy: state.busy.filter(item => item !== action) }); }
  }
  function listen(target: EventTarget, name: string, fn: EventListener) { target.addEventListener(name, fn, { signal: lifecycle.signal }); }
  async function boot() {
    if (disposed) return;
    started = true;
    try {
      if (restoreBucketInvite(location.hash)) history.replaceState(null, '', studioURL(roomId!, currentView()));
    } catch {
      // An invalid/expired invite must not prevent local recovery from loading.
      history.replaceState(null, '', studioURL(roomId!, currentView()));
      notice('This guest invitation is invalid or expired. Ask the host for a new link. Your saved recordings are still available on this device.');
    }
    if ('serviceWorker' in navigator) void navigator.serviceWorker.register(assetURL('sw.js')).catch(() => {});
    await storage().catch(() => {}); await recoverInterrupted(new Set());
    if (disposed) return;
    uploader.start(); await refreshLocal();
    if (roomId && bucketSession()) await studio(); else await home();
    listen(window, 'online', () => { void uploader.tick(); if (state.joined) void poll(); else void review(); });
    listen(window, 'offline', () => { void refreshLocal(); });
    listen(window, 'beforeunload', event => { if (recorder.active || state.pending > 0) { event.preventDefault(); (event as BeforeUnloadEvent).returnValue = ''; } });
    listen(window, 'popstate', () => {
      if (state.joined) { history.pushState(null, '', studioURL(roomId!, state.view)); notice('Leave the studio before switching sessions.'); return; }
      roomId = currentStudio(); room = undefined; identity = undefined; reviewIdentity = undefined;
      void (roomId && bucketSession() ? studio() : home()).catch(error => notice(message(error)));
    });
    listen(window, 'hashchange', () => {
      if (!location.hash) return;
      if (state.joined) { notice('Leave the studio before opening another invitation.'); return; }
      try {
        if (!restoreBucketInvite(location.hash)) return;
        roomId = currentStudio(); room = undefined; identity = undefined; reviewIdentity = undefined;
        history.replaceState(null, '', studioURL(roomId!, currentView()));
        void studio().then(() => uploader.tick()).catch(error => notice(message(error)));
      } catch (error) { notice(message(error)); }
    });
    listen(document, 'visibilitychange', () => { void wake(); if (state.joined && document.visibilityState === 'hidden') notice('Keep this tab visible when possible. Device sleep can interrupt capture.'); });
    listen(document, 'click', () => { document.querySelectorAll('audio').forEach(a => { void a.play().catch(() => {}); }); });
    // Native disclosures keep their own transient open/focus state. Dismiss
    // menu-like disclosures after an action, outside click, or Escape.
    const menus = () => document.querySelectorAll<HTMLDetailsElement>('.session-menu[open],.asset-options[open],.connection-settings[open]');
    listen(document, 'click', event => { menus().forEach(menu => { if (!menu.contains(event.target as Node) || (event.target instanceof Element && event.target.closest('button'))) menu.open = false; }); });
    listen(document, 'keydown', event => { if ((event as KeyboardEvent).key === 'Escape') menus().forEach(menu => { const focused = menu.contains(document.activeElement); menu.open = false; if (focused) menu.querySelector('summary')?.focus(); }); });
    if (navigator.mediaDevices) listen(navigator.mediaDevices, 'devicechange', () => { void devices().catch(() => {}); });
    timers.push(setInterval(() => {
      if (recorder.active) {
        const seconds = Math.floor((Date.now() - recordingStart) / 1000); patch({ timer: `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}` });
        if (Date.now() - lastResponse > 10000) patch({ uploadStatus: 'Host connection lost. Recording continues locally. Use Stop my recording if the session is over.' });
      }
    }, 1000));
    timers.push(setInterval(() => { element<HTMLMeterElement>('studio-mic-meter').value = element<HTMLMeterElement>('mic-meter').value; }, 100));
    timers.push(setInterval(() => { void storage().catch(() => {}); }, 10000));
    timers.push(setInterval(() => { if (!state.joined && navigator.onLine) void (roomId ? review() : state.host ? loadRooms() : Promise.resolve()).catch(() => {}); }, 5000));
  }
  let releaseLock: (() => void) | undefined;
  function start() {
    if (!navigator.locks) { notice('Use current Chrome or Edge over trusted HTTPS or localhost. Web Locks protect local recordings.'); return; }
    void navigator.locks.request('doubletake-studio', { ifAvailable: true }, async lock => {
      if (disposed) return;
      if (!lock) { notice('Doubletake is already open in another tab. Close it, then reload this tab.'); return; }
      const held = new Promise<void>(resolve => { releaseLock = resolve; });
      try { await boot(); await held; } catch (error) { notice(message(error)); }
    }).catch(error => { if (!disposed) notice(message(error)); });
  }
  async function dispose() {
    disposed = true; lifecycle.abort(); callController?.abort(); cancelAnimationFrame(focusFrame); clearTimeout(pollTimer); clearTimeout(noticeTimer); timers.forEach(clearInterval);
    uploader.stop();
    try { await transitionDone; await recorder.stop(0, true); await call?.disconnect(); await preview.dispose(); await wakeLock?.release(); }
    finally { playback.dispose(); setBucketSession(); releaseLock?.(); }
  }
  return { start, perform, dispose };
}
