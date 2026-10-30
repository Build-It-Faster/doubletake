import { test, expect } from 'bun:test';
import { takeAssets, assetState, type ServerRecording } from '../../src/client/takes';
import type { LocalRecording } from '../../src/client/local';
const local: LocalRecording = { id: 'segment-a', room: 'room', identity: { room: 'room', participantId: 'person', name: 'Guest', roomName: 'Session', token: 'local-capability', isHost: false }, take: 1, kind: 'pcm', mime: 'audio/pcm', sampleRate: 48000, started: 1000, stopped: 2000, expected: 2, interrupted: false, synced: false, bytes: 100, uploadedBytes: 25, clockOffset: 0, lastWritten: 1900 };
const server: ServerRecording = { id: 'segment-a', participant: 'person', name: 'Guest', take: 1, kind: 'pcm', mime: 'audio/pcm', started: 1000, stopped: null, expected: null, status: 'recording', interrupted: 0, bytes: 25, uploaded: 1 };
test('review merges local and uploaded copies into one source without losing local-only segments', () => {
  const rows = takeAssets([server], [local, { ...local, id: 'segment-b', started: 1500, interrupted: true }]);
  expect(rows).toHaveLength(2); expect(rows[0].local).toBeDefined(); expect(rows[0].server).toBeDefined();
  expect(rows[0].status).toBe('uploading'); expect(assetState(rows[0])).toBe('25% uploaded');
  expect(rows[1].interrupted).toBe(true);
});
test('review distinguishes recording, uploaded interrupted media, and empty attempts', () => {
  expect(assetState(takeAssets([], [{ ...local, stopped: null }])[0])).toBe('Recording locally');
  expect(assetState(takeAssets([{ ...server, status: 'complete', stopped: 2000, interrupted: 1 }], [local])[0])).toBe('Uploaded · interrupted');
  expect(assetState(takeAssets([], [{ ...local, bytes: 0, expected: 0, synced: true, interrupted: true }])[0])).toBe('No media saved');
  expect(assetState(takeAssets([server], [])[0])).toBe('Awaiting participant');
});
