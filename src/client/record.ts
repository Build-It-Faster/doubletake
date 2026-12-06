import { localRecordingBlob, saveLocalRecording } from './download';
import { forgetRecording, localDB, localWorkspace, recoverInterrupted, type Identity } from './local';
import { assetURL } from './navigation';
import { LocalRecorder } from './recorder';

const mode = document.querySelector<HTMLSelectElement>('#capture-mode')!;
const start = document.querySelector<HTMLButtonElement>('#start-recording')!;
const stop = document.querySelector<HTMLButtonElement>('#stop-recording')!;
const status = document.getElementById('local-status')!;
const preview = document.getElementById('local-preview')!;
const video = preview.querySelector('video')!;
const library = document.getElementById('saved-recordings')!;
const playback = document.getElementById('local-playback')!;
const identity: Identity = { workspace: localWorkspace, room: localWorkspace, participantId: localWorkspace, token: '', isHost: true, name: 'You', roomName: 'On this device' };
let stream: MediaStream | undefined;
let playbackURL: string | undefined;
let take = 0;
let captureError = '';
let phase: 'idle' | 'starting' | 'recording' | 'stopping' = 'idle';

const recorder = new LocalRecorder(error => {
  captureError = error;
  status.textContent = error;
}, () => {
  if (phase === 'recording' && !recorder.active) void finishCapture();
});

function report(error: unknown) {
  status.textContent = error instanceof Error ? error.message : String(error);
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
}

function releaseDevices() {
  stream?.getTracks().forEach(track => track.stop());
  stream = undefined;
  video.srcObject = null;
  preview.hidden = true;
}

async function finishCapture() {
  releaseDevices();
  try {
    await loadLibrary();
    status.textContent = captureError || 'Take saved on this device.';
  } catch (error) { report(error); }
  finally {
    phase = 'idle';
    start.hidden = false;
    start.disabled = false;
    stop.hidden = true;
    stop.disabled = false;
    mode.disabled = false;
  }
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
  mode.disabled = true;
  captureError = '';
  closePlayback();
  status.textContent = 'Opening your devices…';
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { sampleRate: { ideal: 48000 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: mode.value === 'video' ? { width: { ideal: 1920 }, height: { ideal: 1080 } } : false,
    });
    if (stream.getVideoTracks().length) {
      preview.hidden = false;
      video.srcObject = stream;
    }
    await recorder.start(stream, identity, ++take, 0);
    phase = 'recording';
    stream.getTracks().forEach(track => track.addEventListener('ended', () => {
      captureError = 'A recording device disconnected. Any saved audio or video is available below.';
      void stopCapture(true);
    }, { once: true }));
    start.hidden = true;
    stop.hidden = false;
    stop.focus();
    status.textContent = 'Recording on this device…';
  } catch (error) {
    captureError = error instanceof DOMException && error.name === 'NotAllowedError'
      ? 'Allow access to your microphone or camera in your browser, then try again.'
      : error instanceof Error ? error.message : String(error);
    await recorder.stop(0, true).catch(() => {});
    await finishCapture();
  }
});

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
    start.disabled = false;
    status.textContent = 'Ready to record.';
    await new Promise<void>(resolve => window.addEventListener('pagehide', () => resolve(), { once: true }));
  }).catch(report);
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
}
