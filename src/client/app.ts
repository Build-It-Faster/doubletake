import { loadHostAuth } from './host-auth';
import { connectStudioCall, type StudioCall } from './call';
import { RecordingPlayback } from './playback';
import { saveLocalRecording, localRecordingBlob } from './download';
import { DevicePreview } from './devices';
import { takeAssets, assetState, type TakeAsset } from './takes';
import { api, managedApi, clockOffset, roomPath } from './api';
import { BucketWorkspace } from './bucket/workspace';
import { bucketSession, bucketSessionOwner, setBucketSession, restoreBucketInvite } from './bucket/session';
import { localDB, recoverInterrupted, forgetRecording, type LocalRecording, type Identity } from './local';
import { LocalRecorder } from './recorder';
import { Uploader } from './uploader';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const show = (id: string, visible = true) => { $(id).hidden = !visible; };
const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const size = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
function notice(message: string, good = false) {
  clearTimeout(noticeTimer);
  $('notice-message').textContent = message; $('notice').classList.toggle('good', good); show('notice');
  if (good) noticeTimer = setTimeout(() => show('notice', false), 6000);
}
$('notice-close').onclick = () => { clearTimeout(noticeTimer); show('notice', false); };
$<HTMLDetailsElement>('preflight-gain-details').open = !matchMedia('(max-width:760px)').matches;
// Native disclosures remain keyboard accessible; menus dismiss like menus on touch.
document.addEventListener('click', event => {
  const target = event.target as Node;
  document.querySelectorAll<HTMLDetailsElement>('.session-menu[open],.asset-options[open]').forEach(menu => {
    if (!menu.contains(target) || (target instanceof Element && target.closest('button'))) menu.open = false;
  });
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  document.querySelectorAll<HTMLDetailsElement>('.session-menu[open],.asset-options[open]').forEach(menu => {
    menu.open = false; menu.querySelector('summary')?.focus();
  });
});
const error = (e: unknown) => notice(e instanceof Error ? e.message : String(e));
const input = (id: string) => ($<HTMLInputElement>(id)).value;
let roomId = location.pathname.match(/^\/studio\/([a-f0-9-]+)(?:\/takes)?$/)?.[1];
let identity: Identity | undefined;
let reviewIdentity: Identity | undefined;
let authenticatedHost = false;
let authProvider = 'clerk';
let clerkKey = '';
let clerkListening = false;
let remuxAvailable = false;
let currentView: 'studio' | 'takes' = location.pathname.endsWith('/takes') ? 'takes' : 'studio';
let localSnapshot: LocalRecording[] = [];
let reviewTimer: ReturnType<typeof setTimeout> | undefined;
let reviewRunning = false;
let localStream: MediaStream | undefined;
let call: StudioCall | undefined;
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
let captureError = '';
let freeBytes: number | undefined;
let pendingBytes = 0;
let persistent = false;
let wakeLock: WakeLockSentinel | undefined;
const preview = new DevicePreview($<HTMLVideoElement>('preview-video'), $<HTMLMeterElement>('mic-meter'), $('preview-label'));
const playback = new RecordingPlayback($<HTMLDialogElement>('recording-playback'));
const uploadPercent = (uploaded: number, saved: number) => saved > 0 ? Math.min(100, Math.max(0, Math.floor(uploaded / saved * 100))) : 0;
const captureFailure = (message: string) => { captureError = message; error(message); };
const recorder = new LocalRecorder(captureFailure, () => { void refreshLocal(); });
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
  await openStudio(id, token);
}
async function openStudio(id: string, token: string) {
  if (!bucketSession()) { location.href = `/studio/${id}#host=${encodeURIComponent(token)}`; return; }
  roomId = id; currentView = 'studio'; identity = undefined; reviewIdentity = undefined; latestRoom = undefined;
  history.pushState(null, '', `/studio/${id}`);
  show('home', false); await studio();
}
const sessionIdentity = () => identity || reviewIdentity;
const sessionBase = () => `/rooms/${roomId}`;
const mayManage = () => latestRoom?.canManage === true || authProvider === 'legacy' && (authenticatedHost || !!sessionIdentity()?.isHost);
function setView(view: 'studio' | 'takes', historyMode: 'push' | 'replace' | 'none' = 'push') {
  currentView = view;
  show('studio-screen', view === 'studio'); show('takes-screen', view === 'takes');
  for (const name of ['studio', 'takes'] as const) {
    const tab = $<HTMLButtonElement>(`view-${name}`);
    tab.setAttribute('aria-selected', String(name === view)); tab.tabIndex = name === view ? 0 : -1;
  }
  if (roomId && historyMode !== 'none') history[historyMode === 'push' ? 'pushState' : 'replaceState'](null, '', `/studio/${roomId}${view === 'takes' ? '/takes' : ''}${location.hash}`);
  clearTimeout(reviewTimer);
  renderTracks();
  if (view === 'takes') void loadReview();
}
$('device-status').addEventListener('toggle', () => { $('device-status').querySelector('.device-disclosure')!.textContent = $<HTMLDetailsElement>('device-status').open ? 'Close' : 'Details'; });
$('view-studio').onclick = () => setView('studio');
$('view-takes').onclick = () => setView('takes');
$('review-last-take').onclick = () => setView('takes');
document.querySelector('.session-tabs')!.addEventListener('keydown', event => {
  const key = (event as KeyboardEvent).key;
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
  event.preventDefault();
  const next = key === 'Home' ? 'studio' : key === 'End' ? 'takes' : currentView === 'studio' ? 'takes' : 'studio';
  setView(next); $(`view-${next}`).focus();
});
window.addEventListener('popstate', () => {
  const id = location.pathname.match(/^\/studio\/([a-f0-9-]+)(?:\/takes)?$/)?.[1];
  if (bucketSession() && !joined) { roomId = id; if (id) { currentView = location.pathname.endsWith('/takes') ? 'takes' : 'studio'; void studio().catch(error); } else { clearTimeout(reviewTimer); show('studio', false); void home().catch(error); } }
  else if (roomId) setView(location.pathname.endsWith('/takes') ? 'takes' : 'studio', 'none');
});
async function loadReview() {
  if (!roomId || joined || reviewRunning) return;
  reviewRunning = true;
  try {
    const state = await api(sessionBase(), { identity: sessionIdentity() });
    if (joined) return;
    latestRoom = state; $('studio-name').textContent = state.name;
    $('takes-message').textContent = '';
    await refreshLocal();
  } catch {
    $('takes-message').textContent = localSnapshot.some(r => r.room === roomId) ? 'Showing saved local recordings. Uploaded tracks will return when connected.' : 'Enter the studio with your invitation, or sign in as host, to see this session’s takes.';
    renderTracks();
  } finally {
    reviewRunning = false;
    if (currentView === 'takes' && !joined) reviewTimer = setTimeout(() => void loadReview(), 3000);
  }
}
async function loadRooms() {
  const rooms = await api<any[]>('/rooms');
  $('room-count').textContent = String(rooms.length);
  $('room-list').innerHTML = rooms.length ? rooms.map(r => {
    const status = r.recording ? 'Recording' : r.pending_recordings ? 'Awaiting uploads' : r.complete_recordings ? 'Ready to review' : r.take ? 'Awaiting recordings' : r.closed ? 'Closed' : 'Ready';
    const compactStatus = r.recording ? 'REC' : r.pending_recordings ? 'Uploading' : r.complete_recordings ? 'Review' : r.take ? 'Pending' : r.closed ? 'Closed' : 'Ready';
    return `<article class="room-row"><div class="room-info"><h3 title="${escape(r.name)}">${escape(r.name)}</h3><p>${escape(new Date(r.created).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))} · ${r.take} take${r.take === 1 ? '' : 's'}</p></div><span class="session-state${r.recording ? ' recording' : ''}" title="${status}"><span class="wide-label">${status}</span><span class="compact-label">${compactStatus}</span></span><div class="track-actions"><button class="secondary" data-open="${r.id}" aria-label="Open studio: ${escape(r.name)}"><span class="wide-label">Open studio</span><span class="compact-label">Open</span></button>${r.take ? `<a class="text-button" href="/studio/${r.id}/takes" aria-label="Review ${r.take} takes: ${escape(r.name)}"><span class="wide-label">Review takes</span><span class="compact-label">Takes</span></a>` : ''}</div></article>`;
  }).join('') : '<p class="empty-state">No sessions yet. Create one above to start recording.</p>';
}
async function home() {
  show('home');
  let config = await api('/config');
  authProvider = config.authProvider; clerkKey = config.clerkPublishableKey || '';
  if (!bucketSession() && authProvider === 'clerk' && clerkKey) { await prepareHostAuth(); config = await api('/config'); }
  authenticatedHost = config.authenticated; remuxAvailable = config.remuxAvailable === true;
  show('auth-gate', !config.authenticated); show('session-index', config.authenticated);
  $('logout').textContent = bucketSession() ? 'Disconnect bucket' : 'Sign out';
  show('clerk-login', !config.authenticated && authProvider === 'clerk' && config.clerkConfigured);
  show('google-login', !config.authenticated && config.googleConfigured);
  show('login-form', !config.authenticated && config.passwordConfigured); show('create-form', config.authenticated); show('logout', config.authenticated);
  const authResult = new URLSearchParams(location.search).get('auth');
  const message = authProvider === 'clerk' ? (config.clerkConfigured ? '' : 'Host sign-in is not configured. Guests can still use their invitation.') : authResult === 'denied' ? 'This Google account is not on the host allowlist.' : authResult ? 'Sign-in could not finish. Please try again.' : !config.authenticated && !config.googleConfigured && !config.passwordConfigured ? 'Host sign-in is not configured. Set Google credentials or a host password on the server.' : '';
  $('auth-message').textContent = message; show('auth-message', !!message);
  if (authResult) history.replaceState(null, '', '/');
  if (!config.authenticated) $('room-list').innerHTML = '<p class="hint">Sign in to see your sessions. Guests can use their invitation directly.</p>';
  if (config.authenticated) await loadRooms();
  $('bucket-status').textContent = bucketSession() ? `Connected: ${bucketSession()!.connection.bucket}` : 'Credentials stay in memory';
  show('disconnect-bucket', !!bucketSession()); show('remember-bucket', !!bucketSession() && !bucketSession()!.guest);
  // A direct bucket session must remain usable if Clerk or the hosted API is unavailable.
  void loadSavedConnections().catch(() => show('saved-connections', false));
}
async function loadSavedConnections() {
  const config = await managedApi('/config');
  show('saved-connections', config.authenticated && config.authProvider === 'clerk');
  show('auth-gate', !config.authenticated);
  show('clerk-login', !config.authenticated && config.clerkConfigured);
  if (!config.authenticated || config.authProvider !== 'clerk') return;
  const connections = await managedApi<any[]>('/connections');
  $('connection-list').innerHTML = connections.length ? connections.map(c => `<article class="room-row"><div class="room-info"><h3>${escape(c.name)}</h3><p>${escape(c.bucket)} / ${escape(c.prefix)}</p></div><button class="secondary" data-connect="${escape(c.id)}">Connect</button><button class="text-button" data-remove-connection="${escape(c.id)}">Forget</button></article>`).join('') : '<p class="hint">No saved bucket connections. Hosted storage is ready to use.</p>';
}
const bucketForm = $<HTMLFormElement>('bucket-form');
bucketForm.addEventListener('submit', event => {
  event.preventDefault();
  void guarded(bucketForm.querySelector('button')!, async () => {
    const workspace = await BucketWorkspace.connect({ accountId: input('bucket-account').trim(), bucket: input('bucket-name').trim(), prefix: input('bucket-prefix').trim(), accessKeyId: input('bucket-access').trim(), secretAccessKey: input('bucket-secret').trim(), sessionToken: input('bucket-token').trim() || undefined });
    setBucketSession(workspace); bucketForm.reset(); if (roomId) await studio(); else await home(); void uploader.tick();
  });
});
$('disconnect-bucket').onclick = () => { setBucketSession(); void home().catch(error); };
$('remember-bucket').onclick = () => void guarded($('remember-bucket'), async () => {
  const workspace = bucketSession(); if (!workspace || workspace.guest) return;
  const config = await managedApi('/config');
  if (!config.authenticated) { await signInHost(); notice('Sign in with Clerk, then choose Save connection again.'); return; }
  await managedApi('/connections', { method: 'POST', body: { name: workspace.connection.bucket, connection: workspace.connection } });
  await loadSavedConnections(); notice('Encrypted connection saved to your Clerk account. Free today.', true);
});
$('hosted-storage').onclick = () => { setBucketSession(); void home().catch(error); };
$('connection-list').onclick = event => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-connect],[data-remove-connection]'); if (!button) return;
  void guarded(button, async () => {
    if (button.dataset.removeConnection) { await managedApi(`/connections/${button.dataset.removeConnection}`, { method: 'DELETE' }); await loadSavedConnections(); return; }
    const saved = await managedApi(`/connections/${button.dataset.connect}/load`, { method: 'POST', body: {} });
    const workspace = await BucketWorkspace.connect(saved.connection);
    if ((await prepareHostAuth()).user?.id !== saved.ownerId) throw new Error('Clerk account changed. Load this connection again.');
    setBucketSession(workspace, saved.ownerId); if (roomId) await studio(); else await home(); void uploader.tick();
  });
};
$('login-form').addEventListener('submit', event => {
  event.preventDefault();
  void guarded($<HTMLButtonElement>('login-form').querySelector('button')!, async () => {
    await api('/login', { method: 'POST', body: { password: input('password') } });
    $<HTMLInputElement>('password').value = ''; await home();
  });
});
async function prepareHostAuth() {
  const clerk = await loadHostAuth(clerkKey);
  if (!clerkListening) {
    clerkListening = true;
    let user = clerk.user?.id;
    clerk.addListener(state => {
      const next = state.user?.id;
      if (next === user) return;
      user = next;
      if (bucketSessionOwner() && bucketSessionOwner() !== next) { setBucketSession(); void call?.disconnect(); call = undefined; notice('Signed out. Reconnect your bucket to resume synchronization. Local capture remains on this device.'); }
      if (!roomId) { void home().catch(error); void loadSavedConnections().catch(error); }
      else {
        authenticatedHost = !!next;
        show('nav-sessions', authenticatedHost || mayManage());
        show('host-sign-in', !authenticatedHost);
        if (joined) void poll(); else void loadReview();
      }
    });
  }
  return clerk;
}
async function signInHost(signUp = false) {
  if (!clerkKey) { const config = await managedApi('/config'); clerkKey = config.clerkPublishableKey || ''; }
  const clerk = await prepareHostAuth();
  // OAuth redirects keep invitation capabilities in this browser, not redirect URLs.
  if (location.hash && !new URLSearchParams(location.hash.slice(1)).has('bucket')) sessionStorage.setItem(`doubletake-invite:${location.pathname}`, location.hash);
  const options = { forceRedirectUrl: location.origin + location.pathname };
  if (signUp) clerk.openSignUp(options); else clerk.openSignIn(options);
}
$('clerk-sign-in').onclick = () => void signInHost().catch(error);
$('clerk-sign-up').onclick = () => void signInHost(true).catch(error);
$('host-sign-in').onclick = () => void signInHost().catch(error);
$('logout').onclick = () => void (async () => {
  if (bucketSession()) { setBucketSession(); await home(); return; }
  if (authProvider !== 'legacy') await (await prepareHostAuth()).signOut();
  else await api('/logout', { method: 'POST', body: {} });
  location.reload();
})().catch(error);
$('create-form').addEventListener('submit', event => {
  event.preventDefault();
  void guarded($('create-form').querySelector('button')!, async () => {
    const room = await api('/rooms', { method: 'POST', body: { name: input('room-name') } });
    await openStudio(room.id, room.hostToken);
  });
});
document.querySelectorAll<HTMLAnchorElement>('.brand,#nav-sessions').forEach(link => link.addEventListener('click', event => {
  if (!bucketSession()) return;
  event.preventDefault();
  if (joined || recorder.active) { notice('Leave the studio before switching sessions.'); return; }
  clearTimeout(reviewTimer); roomId = undefined; identity = undefined; reviewIdentity = undefined; latestRoom = undefined;
  history.pushState(null, '', '/'); show('studio', false); void home().catch(error);
}));
$('room-list').onclick = event => {
  const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
  if (bucketSession() && link) {
    event.preventDefault();
    const id = new URL(link.href).pathname.split('/')[2];
    void openStudio(id, 'bucket').then(() => setView('takes')).catch(error); return;
  }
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
function callStatus(text: string, live = false) {
  $('call-state').textContent = text; $('call-state').classList.toggle('live', live); show('reconnect', joined && !live);
}
async function connectCall() {
  if (connecting || !localStream || !identity) return;
  connecting = true;
  try {
    await call?.disconnect(); call = undefined;
    document.querySelectorAll('.video-tile:not(.self)').forEach(e => e.remove());
    callStatus('CONNECTING');
    const i = identity;
    const credentials = await api(`${roomPath(i)}/call`, { method: 'POST', identity: i, body: {} });
    if (!joined || !localStream) return;
    const next = await connectStudioCall(credentials, localStream, { status: callStatus, participant: tile, removed: id => document.getElementById(`tile-${id}`)?.remove(), autoplay: () => notice('Click inside the studio to enable guest audio.') }, identity);
    if (!joined) { await next.disconnect(); return; }
    call = next;
  } finally { connecting = false; }
}
async function updateStorage() {
  const estimate = await navigator.storage.estimate();
  freeBytes = estimate.quota ? Math.max(0, estimate.quota - (estimate.usage || 0)) : undefined;
  persistent = await navigator.storage.persisted?.() || false;
  $('free-space').textContent = freeBytes === undefined ? 'Unknown' : size(freeBytes);
  $('storage-detail').textContent = `${freeBytes === undefined ? 'Storage quota unknown' : `${size(freeBytes)} available`} · ${persistent ? 'persistent storage granted' : 'browser-managed storage; keep local backups'}`;
  if (joined && recorder.active && freeBytes !== undefined && freeBytes < 100e6) {
    captureFailure('Local storage is almost full. Recording stopped to protect saved chunks.');
    localStoppedTake = recorder.take; await recorder.stop(offset, true); updateRecorderUI();
  }
}
async function requestWakeLock() {
  if (joined && document.visibilityState === 'visible' && navigator.wakeLock && !wakeLock) {
    try { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = undefined; }); } catch { /* Platform may decline; recording still works while active. */ }
  }
}
$('preview').onclick = () => void guarded($('preview'), async () => {
  if (!navigator.mediaDevices) throw new Error('Open the studio over HTTPS or localhost.');
  await preview.acquire(input('camera'), input('microphone')); await devices();
  await navigator.storage.persist?.(); await updateStorage();
});
for (const id of ['camera', 'microphone']) $(id).onchange = () => {
  if (preview.stream && !joined) void preview.acquire(input('camera'), input('microphone')).catch(error);
};
$('close-studio').onclick = () => void guarded($('close-studio'), async () => {
  const i = auth();
  await api(`${roomPath(i)}/closed`, { method: 'POST', identity: i, body: { closed: !latestRoom?.closed } });
  void poll();
});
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
    const candidate = await db.get('identities', roomId);
    const existing = candidate?.workspace === bucketSession()?.id ? candidate : undefined;
    const fragment = new URLSearchParams(location.hash.slice(1));
    const capability = fragment.get('host') || fragment.get('join') || undefined;
    const result = await api(`/rooms/${roomId}/join`, { method: 'POST', body: { name: input('display-name'), capability, resume: existing && !(fragment.has('host') && !existing.isHost) ? { participantId: existing.participantId, token: existing.token } : undefined } });
    const nextIdentity: Identity = { ...(bucketSession() ? { workspace: bucketSession()!.id } : {}), room: roomId, participantId: result.participantId, token: result.token, name: result.name, isHost: result.isHost, roomName: result.roomName };
    await db.put('identities', nextIdentity);
    const camera = input('camera'), mic = input('microphone');
    try {
      localStream = await preview.acquire(camera, mic);
      captureError = '';
      for (const track of localStream.getTracks()) track.addEventListener('ended', () => {
        if (!joined) return;
        captureFailure(`${track.kind === 'audio' ? 'Microphone' : 'Camera'} disconnected. Rejoin the studio to select a working device.`);
        localStoppedTake = recorder.take; void recorder.stop(offset, true).then(updateRecorderUI).catch(error);
      });
      identity = nextIdentity; reviewIdentity = nextIdentity; clearTimeout(reviewTimer);
      await db.put('identities', identity);
      offset = await clockOffset();
      joined = true; localStoppedTake = 0; show('call-state');
      $('mic-toggle').textContent = 'Mute everywhere'; $('camera-toggle').textContent = 'Camera off';
      history.replaceState(null, '', location.pathname);
      $('studio-name').textContent = identity.roomName;
      show('greenroom', false); show('in-studio'); show('invite', identity.isHost); show('close-studio', identity.isHost); show('record', identity.isHost); show('guest-control', !identity.isHost); show('camera-toggle', camera !== 'none');
      const ownTile = tile(identity.participantId, identity.name, true);
      const video = document.createElement('video'); video.autoplay = true; video.playsInline = true; video.muted = true; video.srcObject = localStream; ownTile.append(video);
      const settings = localStream.getVideoTracks()[0]?.getSettings();
      $('capture-detail').textContent = settings ? `${settings.width} × ${settings.height}` : 'Audio only';
      lastRoomResponse = Date.now();
      await updateStorage(); void requestWakeLock();
      void poll();
      try { await connectCall(); }
      catch { callStatus('LOCAL MODE'); notice('The call could not connect. Local recording and uploads still work. Use Reconnect call to try again.'); }
    } catch (e) {
      if (!joined) { localStream?.getTracks().forEach(t => t.stop()); localStream = undefined; }
      throw e;
    }
  });
});
$('reconnect').onclick = () => void guarded($('reconnect'), async () => {
  await connectCall();
});
$('invite').onclick = () => void guarded($('invite'), async () => {
  const i = auth();
  const { token, bucketInvite } = await api(`${roomPath(i)}/invite`, { method: 'POST', identity: i, body: {} });
  const url = `${location.origin}/studio/${i.room}#${bucketInvite ? `bucket=${encodeURIComponent(bucketInvite)}` : `join=${token}`}`;
  // Hosted invitations rotate; direct bucket invitations are independent scoped grants.
  await navigator.clipboard.writeText(url);
  notice(bucketInvite ? 'Guest invitation copied. Bucket access expires in 24 hours; keep the invitation private.' : 'Guest invitation copied. It replaces the previous unused invitation.', true);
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
  call?.mute('audio', !track.enabled);
  $('mic-toggle').textContent = track.enabled ? 'Mute everywhere' : 'Unmute everywhere';
};
$('camera-toggle').onclick = () => {
  const track = localStream?.getVideoTracks()[0]; if (!track) return;
  track.enabled = !track.enabled;
  call?.mute('video', !track.enabled);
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
  await call?.disconnect(); call = undefined;
  await preview.stop(); localStream = undefined;
  await wakeLock?.release(); wakeLock = undefined;
  if (identity) void api(`${roomPath(identity)}/leave`, { method: 'POST', identity, body: {} }).catch(() => {});
  $('videos').replaceChildren(); show('greenroom'); show('in-studio', false); show('invite', false); show('close-studio', false); show('call-state', false);
  callStatus('LEFT STUDIO'); await refreshLocal(); setView('takes');
});
let polling = false;
async function poll() {
  if (!joined || !identity || polling) return;
  clearTimeout(pollTimer); polling = true;
  try {
    const i = identity;
    await api(`${roomPath(i)}/heartbeat`, { method: 'POST', identity: i, body: { ready: !captureError && !!localStream?.getAudioTracks().some(t => t.readyState === 'live'), recordingTake: recorder.active ? recorder.take : null, detail: { capture: $('capture-detail').textContent, freeBytes, pendingBytes, persistent, error: captureError || undefined } } });
    const state = await api(roomPath(i), { identity: i });
    latestRoom = state; lastRoomResponse = Date.now();
    show('record', state.canManage === true); show('invite', state.canManage === true); show('close-studio', state.canManage === true);
    show('host-sign-in', authProvider === 'clerk' && identity.isHost && !state.canManage);
    renderTracks(); renderPeople(state.participants); void refreshLocal();
    $('close-studio').textContent = state.closed ? 'Reopen studio' : 'Close studio';
    $<HTMLButtonElement>('record').disabled = state.closed || (!state.recording && state.participants.some((p: any) => p.heartbeat > Date.now() - 15000 && !p.ready));
    if (!transition) {
      transition = true;
      try {
        if (recorder.active && (!state.recording || recorder.take !== state.take)) await recorder.stop(offset);
        if (state.recording && !captureError && !recorder.active && localStoppedTake !== state.take && localStream) {
          const delay = state.started - (performance.timeOrigin + performance.now() + offset);
          if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
          // Recheck control after the scheduled wait; the host may have canceled.
          const current = await api(roomPath(i), { identity: i });
          if (joined && localStream && current.recording && current.take === state.take) {
            await recorder.start(localStream, i, state.take, offset);
            recordingStart = Date.now();
          }
        }
      } catch (e) { localStoppedTake = state.take; captureFailure(e instanceof Error ? e.message : String(e)); await recorder.stop(offset, true); }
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
  show('local-stop', active); show('review-last-take', !!latestRoom?.take && !active && !latestRoom.recording);
  void refreshLocal();
  $('videos').classList.toggle('recording-ring', active);
}
function renderPeople(participants: any[]) {
  const active = participants.filter(p => p.heartbeat > Date.now() - 15000);
  $('people-summary').textContent = `${active.length} / 4 connected`;
  $('people').innerHTML = participants.filter(p => active.includes(p) || (latestRoom?.take > 0 && p.recording_take === latestRoom.take)).map(p => {
    const online = active.includes(p), detail = JSON.parse(p.detail || '{}');
    const status = !online ? 'Disconnected' : p.recording_take ? `Recording take ${p.recording_take}` : p.ready ? latestRoom?.recording && Date.now() > latestRoom.started + 5000 ? 'Not recording' : 'Ready' : 'Checking devices';
    return `<div class="person-row"><span class="presence ${online ? 'online' : ''}"></span><strong>${escape(p.name)}${p.is_host ? ' <small>HOST</small>' : ''}</strong><span>${escape(status)}</span>${detail.error ? `<small class="person-error">${escape(detail.error)}</small>` : ''}</div>`;
  }).join('');
}
let renderedTracks = '';
function renderTracks() {
  const assets = takeAssets(latestRoom?.recordings || [], localSnapshot.filter(r => r.room === roomId));
  const numbers = [...new Set<number>([...(latestRoom?.takes || []).map((t: any) => t.take), ...assets.map(r => r.take)])].sort((a, b) => b - a);
  $('takes-count').textContent = numbers.length ? String(numbers.length) : '';
  const duration = (r: TakeAsset) => { if (r.stopped === null) return ''; const seconds = Math.max(0, Math.round((r.stopped - r.started) / 1000)); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; };
  const html = numbers.length ? numbers.map(take => {
    const recordings = assets.filter(r => r.take === take);
    const isRecording = (latestRoom?.recording && latestRoom.take === take) || recordings.some(r => r.local?.stopped === null);
    const status = isRecording ? 'Recording' : recordings.some(r => r.status === 'empty' || r.interrupted) ? 'Check interrupted capture' : recordings.length && recordings.every(r => r.status === 'complete') ? 'Uploaded' : 'Awaiting uploads';
    const people = [...new Set(recordings.map(r => r.participant))];
    return `<article class="take-group" data-take="${take}"><header class="take-heading"><h3>Take ${take}</h3><span class="session-state">${status}</span></header>${people.length ? people.map(person => {
      const tracks = recordings.filter(r => r.participant === person);
      return `<section class="take-person" data-person="${person}"><h4>${escape(tracks[0].name)}</h4>${tracks.map(r => {
        const local = !!r.local && r.local.stopped !== null && r.local.expected > 0;
        const cloud = r.server?.status === 'complete' && (mayManage() || r.participant === sessionIdentity()?.participantId);
        const kind = r.kind === 'pcm' ? 'WAV' : r.mime.startsWith('video/') ? 'Video' : 'Audio';
        const waiting = Math.max(0, r.bytes - r.uploadedBytes);
        const source = r.local ? waiting ? `On this device · ${size(waiting)} awaiting upload` : r.status === 'complete' ? 'Local + uploaded' : 'On this device' : r.status === 'complete' ? 'Uploaded original' : '';
        const sameKind = tracks.filter(t => t.kind === r.kind);
        const segment = sameKind.length > 1 ? ` · segment ${sameKind.findIndex(t => t.id === r.id) + 1}` : '';
        return `<div class="track-row"><span class="track-type">${kind}</span><div class="track-info"><strong>${kind === 'WAV' ? 'Original microphone' : kind === 'Video' ? 'Original camera & audio' : 'Original audio'}${segment}</strong><small>${duration(r)}${source ? ` · ${source}` : ''}</small></div><span class="track-status ${r.status === 'complete' ? 'complete' : ''}">${escape(assetState(r))}</span><div class="track-actions">${local || cloud ? `<button class="secondary" data-play="${r.id}">Play ${kind}</button><details class="asset-options" data-asset-options="${r.id}"><summary>More</summary><div>${local ? `<button class="text-button" data-local-preview="${r.id}">Play local copy</button><button class="text-button" data-local="${r.id}">Save local copy</button>` : ''}${cloud ? `<button class="text-button" data-bucket-preview="${r.id}">Play uploaded original</button><button class="text-button" data-download="${r.id}">Download original</button>${r.kind === 'av' && remuxAvailable ? `<button class="text-button" data-finalize="${r.id}">Prepare MKV</button>` : ''}` : ''}</div></details>` : ''}</div></div>`;
      }).join('')}</section>`;
    }).join('') : '<p class="hint">Waiting for participant recordings to arrive.</p>'}</article>`;
  }).join('') : '<div class="empty-state"><h3>No takes yet</h3><p>Record in the studio. Your takes will appear here.</p><button class="secondary" data-show-studio>Go to studio</button></div>';
  if (html !== renderedTracks) {
    const opened = [...$('tracks').querySelectorAll<HTMLDetailsElement>('details[open]')].map(el => el.dataset.assetOptions);
    $('tracks').innerHTML = html; renderedTracks = html;
    $('tracks').querySelectorAll<HTMLDetailsElement>('details').forEach(el => { el.open = opened.includes(el.dataset.assetOptions); });
  }
}
$('tracks').onclick = event => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-download],[data-finalize],[data-bucket-preview],[data-play],[data-show-studio]');
  if (!button) return;
  void guarded(button, async () => {
    if (button.hasAttribute('data-show-studio')) { setView('studio'); return; }
    const i = sessionIdentity(), rec = button.dataset.download || button.dataset.finalize || button.dataset.bucketPreview || button.dataset.play;
    if (button.dataset.play) {
      const asset = takeAssets(latestRoom?.recordings || [], localSnapshot.filter(r => r.room === roomId)).find(r => r.id === rec);
      if (!asset) throw new Error('This recording is no longer available.');
      const local = asset.local && asset.local.stopped !== null && asset.local.expected > 0 ? asset.local : undefined;
      await playback.open({ title: `${asset.name} / Take ${asset.take} / ${asset.kind === 'pcm' ? 'WAV' : 'Original'}`, mime: asset.mime, source: local ? 'local' : 'bucket', interrupted: asset.interrupted, load: local ? () => localRecordingBlob(local) : async () => (await api(`${sessionBase()}/recordings/${rec}/download`, { method: 'POST', identity: i, body: { preview: true } })).url });
      return;
    }
    if (button.dataset.bucketPreview) {
      const recording = latestRoom.recordings.find((r: any) => r.id === rec);
      if (!recording) throw new Error('This recording is no longer available.');
      await playback.open({ title: `${recording.name} / Take ${recording.take} / ${recording.kind === 'pcm' ? 'WAV' : 'Original A/V'}`, mime: recording.mime, source: 'bucket', interrupted: !!recording.interrupted, load: async () => (await api(`${sessionBase()}/recordings/${rec}/download`, { method: 'POST', identity: i, body: { preview: true } })).url });
      return;
    }
    const result = await api(`${sessionBase()}/recordings/${rec}/download`, { method: 'POST', identity: i, body: { finalized: !!button.dataset.finalize } });
    if (result.url) { download(result.url); return; }
    let status = result.job;
    notice('Finalizing the container on the server. Your original is unchanged.', true);
    while (status.status !== 'complete') {
      if (status.status === 'failed') throw new Error(status.error);
      await new Promise(resolve => setTimeout(resolve, 1500));
      status = await api(`${sessionBase()}/exports/${result.job.id}`, { identity: i });
    }
    if (!status.url) status = await api(`${sessionBase()}/exports/${result.job.id}`, { identity: i });
    download(status.url);
  });
};
$('manifest').onclick = () => void guarded($('manifest'), async () => {
  const manifest = await api(`${sessionBase()}/manifest`, { identity: sessionIdentity() });
  downloadBlob(new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }), 'timing-manifest.json');
});
async function refreshLocal() {
  if (localRefreshRunning) { localRefreshPending = true; return; }
  localRefreshRunning = true;
  try {
    const db = await localDB;
    const recordings = await db.getAll('recordings');
    localSnapshot = recordings;
    let total = 0, pending = 0;
    const rows: string[] = [];
    for (const r of recordings) {
      const bytes = r.bytes || 0, unuploaded = Math.max(0, bytes - (r.uploadedBytes || 0));
      total += bytes; pending += unuploaded;
      const percent = uploadPercent(bytes - unuploaded, bytes);
      const progress = bytes ? `${percent}% uploaded · ${size(bytes - unuploaded)} / ${size(bytes)} · ${size(unuploaded)} buffered` : 'No saved bytes yet';
      rows.push(`<article class="recovery-row"><span class="track-type">${r.kind === 'pcm' ? 'WAV' : 'A/V'}</span><div class="track-info"><strong>${escape(r.identity.roomName)} / ${escape(r.identity.name)} / Take ${r.take}</strong><small>${progress} · ${r.synced && !r.expected ? 'empty capture; no media saved' : r.synced ? 'verified in bucket' : r.stopped === null ? 'recording locally' : 'upload pending'}${r.interrupted ? ' · interrupted; playback may need repair' : ''}</small><progress max="100" value="${percent}" aria-label="${escape(r.identity.name)} take ${r.take} ${r.kind} upload progress"></progress></div><div class="track-actions">${r.stopped !== null && r.expected ? `<button class="text-button" data-local-preview="${r.id}">Preview local</button><button class="text-button" data-local="${r.id}">Save local</button>` : ''}${r.synced ? `<button class="text-button danger" data-forget="${r.id}">Remove copy</button>` : ''}</div></article>`);
    }
    $('upload-transport').textContent = uploader.paused ? 'Paused' : uploader.transport;
    pendingBytes = pending;
    const devicePercent = uploadPercent(total - pending, total);
    $('upload-percent').textContent = total ? `${devicePercent}% uploaded` : '';
    const finalizing = recordings.some(r => r.stopped !== null && !r.synced);
    const interrupted = recordings.filter(r => r.interrupted).length;
    $('device-status-label').textContent = `${recorder.active ? 'Recording locally' : pending ? uploader.paused ? 'Uploads paused' : 'Uploading' : finalizing ? 'Confirming uploads' : total ? 'Upload complete' : recordings.length ? 'No media saved' : 'This device is ready'}${pending ? ` · ${size(pending)} waiting to upload` : ''}${!recorder.active && interrupted ? ` · ${interrupted} interrupted capture${interrupted === 1 ? '' : 's'}` : ''}`;
    $('device-status').classList.toggle('is-recording', recorder.active);
    show('device-empty', !recordings.length);
    $<HTMLProgressElement>('upload-progress').value = devicePercent;
    $('upload-detail').textContent = total ? `${size(total - pending)} uploaded / ${size(total)} saved · ${size(pending)} buffered` : 'No saved media yet.';
    $('recovery-upload-summary').textContent = total ? `${uploadPercent(total - pending, total)}% of this device’s saved media uploaded · ${size(pending)} still buffered${recordings.some(r => r.stopped === null) ? ' · percentage updates as recording grows' : ''}` : '';
    $('local-bytes').textContent = size(total); $('pending-bytes').textContent = size(pending);
    if (uploader.paused) $('upload-state').textContent = 'Uploads paused. Local capture continues; resume before leaving.';
    else if (uploader.lastError) $('upload-state').textContent = uploader.lastError;
    else if (!pending && recordings.every(r => r.synced || !r.expected)) $('upload-state').textContent = 'All saved chunks are verified in your bucket.';
    else if (pending && navigator.onLine) $('upload-state').textContent = 'Uploading in the background. Keep this tab open until finished.';
    show('recovery', recordings.length > 0);
    renderTracks();
    const html = rows.join(''); if ($('recovery-list').innerHTML !== html) $('recovery-list').innerHTML = html;
  } catch (e) { error(e); }
  finally { localRefreshRunning = false; if (localRefreshPending) { localRefreshPending = false; setTimeout(() => void refreshLocal(), 250); } }
}
$('pause-upload').onclick = () => { uploader.setPaused(!uploader.paused); $('pause-upload').textContent = uploader.paused ? 'Resume uploads' : 'Pause uploads'; };
$('pause-upload').textContent = uploader.paused ? 'Resume uploads' : 'Pause uploads';
$('retry').onclick = () => { uploader.setPaused(false); $('pause-upload').textContent = 'Pause uploads'; void uploader.tick(); notice('Retrying outstanding uploads.', true); };
const handleLocalAction = (event: MouseEvent) => {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-local],[data-forget],[data-local-preview]');
  if (!button) return;
  void guarded(button, async () => {
    const db = await localDB;
    const id = button.dataset.local || button.dataset.forget || button.dataset.localPreview!;
    const rec = await db.get('recordings', id); if (!rec) return;
    if (button.dataset.localPreview) {
      await playback.open({ title: `${rec.identity.name} / Take ${rec.take} / ${rec.kind === 'pcm' ? 'WAV' : 'Original A/V'}`, mime: rec.mime, source: 'local', interrupted: rec.interrupted, load: () => localRecordingBlob(rec) });
      return;
    }
    if (button.dataset.forget) {
      if (!rec.synced || !confirm('Remove this browser copy? Check your cloud download first.')) return;
      await forgetRecording(id); await refreshLocal(); return;
    }
    try { await saveLocalRecording(rec); } catch (e) { if (!(e instanceof DOMException && e.name === 'AbortError')) throw e; }
  });
};
$('recovery-list').onclick = handleLocalAction;
$('tracks').addEventListener('click', handleLocalAction);
window.addEventListener('online', () => { void uploader.tick(); if (joined) void poll(); else if (roomId && currentView === 'takes') void loadReview(); else if (!roomId) void home().catch(() => {}); });
window.addEventListener('beforeunload', event => { if (recorder.active || pendingBytes > 0) { event.preventDefault(); event.returnValue = ''; } });
document.addEventListener('click', () => { document.querySelectorAll('audio').forEach(a => { void a.play().catch(() => {}); }); });
setInterval(() => {
  if (recorder.active) { const secs = Math.floor((Date.now() - recordingStart) / 1000); $('timer').textContent = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`; }
  if (joined && recorder.active && Date.now() - lastRoomResponse > 10000) $('upload-state').textContent = 'Host connection lost. Recording continues locally. Use Stop my recording if the session is over.';
}, 1000);
document.addEventListener('visibilitychange', () => { void requestWakeLock(); if (joined && document.visibilityState === 'hidden') notice('Keep this tab visible when possible. Device sleep can interrupt capture.'); });
setInterval(() => { $<HTMLMeterElement>('studio-mic-meter').value = $<HTMLMeterElement>('mic-meter').value; }, 100);
setInterval(() => { void updateStorage().catch(() => {}); }, 10000);
setInterval(() => { if (!roomId && authenticatedHost && navigator.onLine && document.visibilityState === 'visible') void loadRooms().catch(() => {}); }, 5000);
async function studio() {
  if (!roomId) return;
  show('home', false);
  show('studio');
  const saved = await (await localDB).get('identities', roomId);
  reviewIdentity = saved?.workspace === bucketSession()?.id ? saved : undefined;
  try { const config = await api('/config'); authenticatedHost = config.authenticated; authProvider = config.authProvider; clerkKey = config.clerkPublishableKey || '';
    if (authProvider === 'clerk' && clerkKey && (saved?.isHost || new URLSearchParams(location.hash.slice(1)).has('host') || authenticatedHost)) {
      await prepareHostAuth(); authenticatedHost = (await api('/config')).authenticated;
    }
    show('host-sign-in', authProvider === 'clerk' && !authenticatedHost);
  } catch { /* Local takes stay available offline. */ }
  show('nav-sessions', authenticatedHost || mayManage());
  setView(currentView, 'none');
  if (saved) { $<HTMLInputElement>('display-name').value = saved.name; $('studio-name').textContent = saved.roomName; }
  await devices().catch(error);

}
async function boot() {
  if (restoreBucketInvite(location.hash)) history.replaceState(null, '', location.pathname);
  const restoredInvite = sessionStorage.getItem(`doubletake-invite:${location.pathname}`);
  if (restoredInvite && !location.hash) { history.replaceState(null, '', location.pathname + restoredInvite); sessionStorage.removeItem(`doubletake-invite:${location.pathname}`); }
  if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(() => {});
  await updateStorage().catch(() => {});
  await recoverInterrupted(new Set());
  uploader.start(); await refreshLocal();
  navigator.mediaDevices?.addEventListener('devicechange', () => { if (roomId) void devices().catch(error); });
  if (roomId) {
    const saved = await (await localDB).get('identities', roomId);
    if (saved?.workspace && !bucketSession()) { show('home'); show('auth-gate'); await home().catch(() => {}); notice('Reconnect your bucket, or load its saved Clerk connection, to reopen this studio. Local recordings remain on this device.'); }
    else await studio();
  } else { try { await home(); } catch { show('home'); show('auth-gate'); notice('Server unavailable. Your saved local copies remain accessible below. Uploads will retry automatically.'); } }
}
// One recorder/uploader per browser profile. A second tab must not finalize an active first tab's files.
if (navigator.locks) {
  void navigator.locks.request('doubletake-studio', { ifAvailable: true }, async lock => {
    if (!lock) { notice('Doubletake is already open in another tab. Close it, then reload this tab.'); return; }
    await boot().catch(error);
    await new Promise<void>(() => {});
  });
} else notice(!window.isSecureContext ? 'Open this studio over trusted HTTPS (or localhost). Browser recording and local recovery need a secure connection.' : 'This browser does not support Web Locks, which protect local recordings. Use a current Chrome or Edge browser.');
