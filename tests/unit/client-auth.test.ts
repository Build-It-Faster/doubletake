import { test, expect, mock } from 'bun:test';
import { api } from '../../src/client/api';
import { setBucketSession } from '../../src/client/bucket/session';

test('a disconnected static client never sends participant or provider credentials to a hosted API', async () => {
  const original = globalThis.fetch;
  const fetcher = mock(async () => Response.json({ ok: true }));
  globalThis.fetch = Object.assign(fetcher, { preconnect: original.preconnect });
  setBucketSession();
  try {
    await expect(api('/rooms/room/heartbeat', { method: 'POST', body: { ready: true }, identity: { room: 'room', participantId: 'participant', token: 'old-capability', name: 'Guest', roomName: 'Studio', isHost: false } })).rejects.toThrow('Connect your bucket');
    expect(fetcher).not.toHaveBeenCalled();
  } finally { globalThis.fetch = original; }
});
