import { localRecordingBlob, saveLocalRecording } from './download';
import { captureErrorMessage, DevicePreview } from './devices';
import { availableRecordingBytes, forgetRecording, localDB, localWorkspace, recoverInterrupted, type Identity } from './local';
import { assetURL } from './navigation';
import { LocalRecorder } from './recorder';

const mode = document.querySelector<HTMLSelectElement>('#capture-mode')!;
const start = document.querySelector<HTMLButtonElement>('#start-recording')!;
const stop = document.querySelector<HTMLButtonElement>('#stop-recording')!;
const check = document.querySelector<HTMLButtonElement>('#check-microphone')!;
const status = document.getElementById('local-status')!;
const preview = document.getElementById('local-preview')!;
const video = preview.querySelector('video')!;
const gain = document.getElementById('local-gain')!;
const devices = new DevicePreview(video, document.querySelector<HTMLMeterElement>('#mic-meter')!, document.getElementById('local-preview-label')!);
const library = document.getElementById('saved-recordings')!;
const playback = document.getElementById('local-playback')!;
const identity: Identity = { workspace: localWorkspace, room: localWorkspace, participantId: localWorkspace, token: '', isHost: true, name: 'You', roomName: 'On this device' };
let playbackURL: string | undefined;
let take = 0;
let captureError = '';
let phase: 'idle' | 'checking' | 'starting' | 'recording' | 'stopping' = 'idle';

const recorder = new LocalRecorder(error => {
  captureError = error;
  status.textContent = error;
}, () => {
  if (phase === 'recording' && !recorder.active) void finishCapture();
});

function report(error: unknown) {
  status.textContent = captureErrorMessage(error);
}

function closePlayback() {
  playback.replaceChildren();
  if (playbackURL) URL.revokeObjectURL(playbackURL);
  playbackURL = undefined;
}

async function loadLibrary() {
  const records = (await (await localDB).getAll('recordings')).filter(recording => recording.identity.workspace === localWorkspace);
  take = Math.max(take, ...records.map(recording => recording.take));
  const rows = records.filter(recording => recording.stopped !== null && recording.bytes > 0)
    .sort((a, b) => b.take - a.take || a.kind.localeCompare(b.kind))
    .map(recording => {
      const format = recording.kind === 'pcm' ? 'WAV' : recording.mime.startsWith('video/') ? 'original video' : 'original audio';
      const row = document.createElement('article');
      row.className = 'local-recording';
      const title = document.createElement('h3');
      title.textContent = `Take ${recording.take} · ${format}`;
      const detail = document.createElement('p');
      detail.className = 'hint';
      detail.textContent = new Date(recording.started).toLocaleString() + (recording.interrupted ? ' · Interrupted' : '');
      const actions = document.createElement('div');
      actions.className = 'local-actions';
      function action(label: string, run: () => Promise<void>, style = 'secondary') {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = style;
        button.textContent = label;
        button.addEventListener('click', async () => {
          button.disabled = true;
          try { await run(); } catch (error) { if (!(error instanceof DOMException && error.name === 'AbortError')) report(error); }
          finally { button.disabled = false; }
        });
        return button;
      }
      actions.append(action(`Play ${format}`, async () => {
        const blob = await localRecordingBlob(recording);
        closePlayback();
        playbackURL = URL.createObjectURL(blob);
        const media = document.createElement(recording.mime.startsWith('video/') ? 'video' : 'audio');
        media.setAttribute('aria-label', title.textContent || 'Recording');
        media.controls = true;
        media.src = playbackURL;
        playback.append(media, action('Close playback', async () => closePlayback(), 'text-button'));
        media.scrollIntoView({ block: 'nearest' });
        await media.play().catch(() => {});
      }), action(`Download ${format}`, () => saveLocalRecording(recording)), action('Delete', async () => {
        if (!confirm(`Delete Take ${recording.take} (${format}) from this browser?`)) return;
        await forgetRecording(recording.id);
        closePlayback();
        await loadLibrary();
      }, 'text-button danger'));
      row.append(title, detail, actions);
      return row;
    });
  const empty = document.createElement('p');
  empty.className = 'hint';
  empty.textContent = 'No recordings saved yet.';
  library.replaceChildren(...(rows.length ? rows : [empty]));
  return records.filter(recording => recording.take === take && recording.stopped !== null && recording.bytes > 0);
}

async function releaseDevices() {
  preview.hidden = true;
  gain.hidden = true;
  check.textContent = 'Check microphone';
  await devices.stop();
}

async function openDevices() {
  const stream = await devices.acquire(mode.value === 'video' ? '' : 'none', '');
  preview.hidden = !stream.getVideoTracks().length;
  gain.hidden = false;
  return stream;
}

function setIdle() {
  phase = 'idle';
  start.hidden = false;
  start.disabled = false;
  stop.hidden = true;
  stop.disabled = false;
  check.hidden = false;
  check.disabled = false;
  mode.disabled = false;
}

async function finishCapture() {
  try {
    await releaseDevices();
    const saved = await loadLibrary();
    if (captureError) status.textContent = captureError;
    else if (!saved.length) status.textContent = 'No media was saved. Try recording a little longer.';
    else if (saved.length === 1) {
      const format = saved[0]!.kind === 'pcm' ? 'WAV' : mode.value === 'video' ? 'original video' : 'original audio';
      status.textContent = `Only the ${format} was saved. Try recording a little longer if you need both files.`;
    } else if (saved.some(recording => recording.interrupted)) status.textContent = 'Take recovered. Check playback before exporting the interrupted files.';
    else status.textContent = 'Take saved on this device.';
  } catch (error) { report(error); }
  finally { setIdle(); start.focus(); }
}

async function stopCapture(interrupted = false) {
  if (phase !== 'recording') return;
  phase = 'stopping';
  stop.disabled = true;
  status.textContent = 'Saving take…';
  try { await recorder.stop(0, interrupted); }
  catch (error) { captureError = error instanceof Error ? error.message : String(error); }
  await finishCapture();
}

start.addEventListener('click', async () => {
  if (phase !== 'idle') return;
  phase = 'starting';
  start.disabled = true;
  check.disabled = true;
  mode.disabled = true;
  captureError = '';
  closePlayback();
  status.textContent = 'Opening your devices…';
  try {
    const free = await availableRecordingBytes().catch(() => undefined);
    if (free === 0) throw new Error('Browser storage is full. Download and remove older recordings to free space.');
    const stream = await openDevices();
    await recorder.start(stream, identity, ++take, 0);
    void navigator.storage.persist?.().catch(() => {});
    phase = 'recording';
    stream.getTracks().forEach(track => track.addEventListener('ended', () => {
      captureError = 'A recording device disconnected. Any saved audio or video is available below.';
      void stopCapture(true);
    }, { once: true }));
    start.hidden = true;
    check.hidden = true;
    stop.hidden = false;
    stop.focus();
    status.textContent = free !== undefined && free < 500e6 ? 'Recording on this device… Browser storage is low.' : 'Recording on this device…';
  } catch (error) {
    captureError = captureErrorMessage(error);
    await recorder.stop(0, true).catch(() => {});
    await finishCapture();
  }
});

async function checkDevices(open: boolean) {
  if (phase !== 'idle') return;
  phase = 'checking';
  start.disabled = true;
  check.disabled = true;
  mode.disabled = true;
  status.textContent = open ? 'Opening your devices…' : 'Turning off preview…';
  try {
    if (open) {
      closePlayback();
      await openDevices();
      check.textContent = 'Turn off preview';
      status.textContent = 'Speak at your recording level, then start when ready.';
    } else {
      await releaseDevices();
      status.textContent = 'Ready to record.';
    }
  } catch (error) { report(error); }
  finally { setIdle(); }
}

check.addEventListener('click', () => void checkDevices(!devices.stream));
mode.addEventListener('change', () => { if (devices.stream) void checkDevices(false); });
stop.addEventListener('click', () => void stopCapture());
window.addEventListener('beforeunload', event => {
  if (phase === 'recording' || phase === 'stopping') event.preventDefault();
});

if ('serviceWorker' in navigator) void navigator.serviceWorker.register(assetURL('sw.js')).catch(() => {});
if (!navigator.locks || !navigator.mediaDevices || !window.MediaRecorder || !window.AudioWorkletNode) {
  status.textContent = 'Open this page in a current browser over HTTPS to record.';
} else {
  // Share the studio's lock so another tab cannot mark an active take interrupted.
  void navigator.locks.request('doubletake-studio', { ifAvailable: true }, async lock => {
    if (!lock) {
      status.textContent = 'Doubletake is open in another tab. Close it, then reload this page.';
      return;
    }
    await recoverInterrupted(new Set());
    await loadLibrary();
    setIdle();
    status.textContent = 'Ready to record.';
    await new Promise<void>(resolve => window.addEventListener('pagehide', () => resolve(), { once: true }));
  }).catch(report);
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
}
