import { test, expect, mock } from 'bun:test';
import { api, setHostToken } from '../../src/client/api';

test('a hung Clerk refresh cannot prevent participant recovery requests reaching the server', async () => {
  const original = globalThis.fetch;
  const received: RequestInit[] = [];
  globalThis.fetch = Object.assign(mock(async (_url: string | URL | Request, options?: RequestInit) => {
    received.push(options!);
    return Response.json({ ok: true });
  }), { preconnect: original.preconnect });
  setHostToken(() => new Promise(() => {}));
  try {
    const result = await api('/rooms/room/heartbeat', { method: 'POST', body: { ready: true }, identity: { room: 'room', participantId: 'participant', token: 'capture-capability', name: 'Guest', roomName: 'Studio', isHost: false } });
    expect(result.ok).toBe(true);
    const headers = new Headers(received[0].headers);
    expect(headers.get('X-Participant-Token')).toBe('capture-capability');
    expect(headers.get('Authorization')).toBeNull();
  } finally { globalThis.fetch = original; setHostToken(() => Promise.resolve(null)); }
});
