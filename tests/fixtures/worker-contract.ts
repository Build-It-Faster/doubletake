import { createHash } from 'node:crypto';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { strict as assert } from 'node:assert';
const origin = 'http://127.0.0.1:8799';
const mf = new Miniflare(convertV4MiniflareOptions({ name: 'doubletake-test', port: 8799,
  modules: true, scriptPath: '.worker-build/index.js', compatibilityDate: '2026-11-03', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { ROOMS: { className: 'RoomCoordinator', useSQLite: true } }, r2Buckets: ['CAPTURE_BUCKET'],
  bindings: { AUTH_PROVIDER: 'legacy', APP_ORIGIN: origin, HOST_PASSWORD: 'worker-contract-password', CALL_PROVIDER: 'p2p', S3_PREFIX: 'contract/', S3_BUCKET: 'bucket', S3_REGION: 'auto', S3_ENDPOINT: 'https://storage.test', S3_ACCESS_KEY_ID: 'test-key', S3_SECRET_ACCESS_KEY: 'test-secret' },
}));
try {
  const request = async (path: string, body?: unknown, headers: Record<string, string> = {}) => mf.dispatchFetch(`${origin}/api${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { Origin: origin, ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const home = await mf.dispatchFetch(origin + '/'); assert.equal(home.status, 200); assert((await home.text()).includes('Doubletake'));
  assert.equal((await mf.dispatchFetch(origin + '/.env')).status, 404);
  const login = await request('/login', { password: 'worker-contract-password' }); assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const created = await request('/rooms', { name: 'Worker studio' }, { Cookie: cookie }); assert.equal(created.status, 201);
  const room = await created.json() as any;
  async function join(capability: string, name: string) {
    const response = await request(`/rooms/${room.id}/join`, { name, capability }); assert.equal(response.status, 200);
    const p = await response.json() as any;
    const headers = { Authorization: `Bearer ${p.token}`, 'X-Participant-Id': p.participantId };
    await request(`/rooms/${room.id}/heartbeat`, { ready: true }, headers);
    return { p, headers };
  }
  const host = await join(room.hostToken, 'Host'), guest = await join(room.guestToken, 'Guest');
  const credentials = await (await request(`/rooms/${room.id}/call`, {}, host.headers)).json() as any;
  assert.equal(credentials.provider, 'p2p'); assert.equal(credentials.iceServers[0].urls, 'stun:stun.cloudflare.com:3478');
  const rid = crypto.randomUUID(), base = `/rooms/${room.id}/recordings/${rid}`, started = Date.now();
  assert.equal((await request(`/rooms/${room.id}/control`, { action: 'start' }, host.headers)).status, 200);
  assert.equal((await request(`/rooms/${room.id}/recordings`, { id: rid, take: 1, kind: 'av', mime: 'video/webm', started }, host.headers)).status, 201);
  const bytes = new Uint8Array([1, 2, 3, 4]), checksum = createHash('sha256').update(bytes).digest('hex');
  assert.equal((await request(`${base}/chunks`, { seq: 0, size: 8 * 1024 * 1024 + 1, checksum }, host.headers)).status, 400);
  const grant = await request(`${base}/chunks`, { seq: 0, size: bytes.length, checksum }, host.headers); assert.equal(grant.status, 200);
  assert((await grant.json() as any).url.includes(`/uploads/${room.id}/${host.p.participantId}/${rid}/`));
  assert.equal((await mf.dispatchFetch(`${origin}/api${base}/chunks/0/proxy`, { method: 'POST', headers: { Origin: origin, ...host.headers }, body: bytes })).status, 200);
  assert.equal((await request(`${base}/chunks/0/confirm`, {}, host.headers)).status, 200);
  assert.equal((await request(`${base}/finish`, { expected: 1, stopped: started + 100, interrupted: false }, host.headers)).status, 200);
  const ticket = await (await request(`${base}/download`, {}, host.headers)).json() as any;
  const download = await mf.dispatchFetch(origin + ticket.url, { headers: { Range: 'bytes=1-2' } });
  assert.equal(download.status, 206); assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes.slice(1, 3));
  // PCM emits a WAV header before reading R2; later pulls still need the request runtime.
  const pcmId = crypto.randomUUID(), pcmBase = `/rooms/${room.id}/recordings/${pcmId}`;
  assert.equal((await request(`/rooms/${room.id}/recordings`, { id: pcmId, take: 1, kind: 'pcm', mime: 'audio/pcm', sampleRate: 48000, started }, host.headers)).status, 201);
  for (let seq = 0; seq < 2; seq++) {
    await request(`${pcmBase}/chunks`, { seq, size: bytes.length, checksum }, host.headers);
    assert.equal((await mf.dispatchFetch(`${origin}/api${pcmBase}/chunks/${seq}/proxy`, { method: 'POST', headers: { Origin: origin, ...host.headers }, body: bytes })).status, 200);
    assert.equal((await request(`${pcmBase}/chunks/${seq}/confirm`, {}, host.headers)).status, 200);
  }
  assert.equal((await request(`${pcmBase}/finish`, { expected: 2, stopped: started + 100, interrupted: false }, host.headers)).status, 200);
  const pcmTicket = await (await request(`${pcmBase}/download`, {}, host.headers)).json() as any;
  const wav = new Uint8Array(await (await mf.dispatchFetch(origin + pcmTicket.url)).arrayBuffer());
  assert.equal(new TextDecoder().decode(wav.slice(0, 4)), 'RIFF');
  assert.deepEqual(wav.slice(44), new Uint8Array([...bytes, ...bytes]));
  assert.equal((await request(`${base}/download`, { finalized: true }, host.headers)).status, 409);
  const manifest = await (await request(`/rooms/${room.id}/manifest`, undefined, host.headers)).json() as any;
  assert.equal(manifest.recordings[0].status, 'complete'); assert.equal(manifest.recordings[0].chunks[0].upload_key, undefined);
  assert.equal((await request('/rooms', undefined, { Cookie: cookie })).status, 200);
  // Room state is read from R2, not the catalog object's previously cached room list.
  const list = await (await request('/rooms', undefined, { Cookie: cookie })).json() as any[];
  assert.equal(list.find(r => r.id === room.id).take, 1);
  const frames: any[] = [];
  async function socket(person: typeof host) {
    const ticket = (await (await request(`/rooms/${room.id}/signals/ticket`, {}, person.headers)).json() as any).ticket;
    const response = await mf.dispatchFetch(`${origin}/api/rooms/${room.id}/signals`, { headers: { Origin: origin, Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `doubletake, ticket.${ticket}` } });
    assert.equal(response.status, 101);
    const ws = response.webSocket!;
    ws.addEventListener('message', event => { if (event.data !== 'pong') frames.push(JSON.parse(String(event.data))); }); ws.accept();
    assert.equal((await mf.dispatchFetch(`${origin}/api/rooms/${room.id}/signals`, { headers: { Origin: origin, Upgrade: 'websocket', 'Sec-WebSocket-Protocol': `doubletake, ticket.${ticket}` } })).status, 401);
    return ws;
  }
  const hostSocket = await socket(host), guestSocket = await socket(guest);
  await new Promise(resolve => setTimeout(resolve, 50));
  const welcome = frames.filter(m => m.type === 'welcome'); assert.equal(welcome.length, 2);
  const guestPeer = welcome.find(m => m.self.id === guest.p.participantId).self;
  hostSocket.send(JSON.stringify({ to: guestPeer.id, connection: guestPeer.connection, data: { description: { type: 'offer', sdp: 'test-sdp' } } }));
  await new Promise(resolve => setTimeout(resolve, 50));
  const forwarded = frames.find(m => m.type === 'signal'); assert.equal(forwarded.from, host.p.participantId); assert.equal(forwarded.data.description.sdp, 'test-sdp');
  await mf.unsafeEvictDurableObject('doubletake-test', 'RoomCoordinator', { name: `room:${room.id}`, webSockets: 'hibernate' });
  assert.equal((await (await request(`/rooms/${room.id}/manifest`, undefined, host.headers)).json() as any).recordings[0].status, 'complete');
  hostSocket.send(JSON.stringify({ to: guestPeer.id, connection: guestPeer.connection, data: { description: { type: 'offer', sdp: 'after-hibernation' } } }));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert(frames.some(m => m.type === 'signal' && m.data.description.sdp === 'after-hibernation'));
  hostSocket.close(); guestSocket.close();
  const bucket = await mf.getR2Bucket('CAPTURE_BUCKET');
  assert.equal((await bucket.list({ prefix: 'contract/sessions/' })).objects.length, 3);
  assert.equal((await request('/logout', {}, { Cookie: cookie })).status, 200);
  assert.equal((await request(`/rooms/${room.id}/manifest`, undefined, { Cookie: cookie })).status, 401);
  console.log('Worker runtime contract passed');
  if (process.env.RUN_BROWSER_CONTRACT === '1') {
    const { chromium, expect } = await import('@playwright/test');
    const browser = await chromium.launch({ headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    try {
      const a = await browser.newContext({ permissions: ['camera', 'microphone'] });
      const b = await browser.newContext({ permissions: ['camera', 'microphone'] });
      const hostPage = await a.newPage(), guestPage = await b.newPage();
      const browserErrors: string[] = [];
      for (const page of [hostPage, guestPage]) page.on('pageerror', error => browserErrors.push(error.message));
      await hostPage.goto(origin);
      await hostPage.getByLabel('Host password').fill('worker-contract-password');
      await hostPage.getByRole('button', { name: 'Unlock studio' }).click();
      await hostPage.getByLabel('Session name').fill('P2P browser contract');
      await hostPage.getByRole('button', { name: 'Create session' }).click();
      await hostPage.getByLabel('Your name').fill('Host');
      await hostPage.getByRole('button', { name: 'Enter studio' }).click();
      await expect(hostPage.locator('#in-studio')).toBeVisible({ timeout: 20000 });
      const browserRoom = new URL(hostPage.url()).pathname.split('/').pop()!;
      const invitation = await (await hostPage.request.post(`${origin}/api/rooms/${browserRoom}/invite`, { data: {} })).json();
      await guestPage.goto(`${origin}/studio/${browserRoom}#join=${invitation.token}`);
      await guestPage.getByLabel('Your name').fill('Guest');
      await guestPage.getByRole('button', { name: 'Enter studio' }).click();
      await expect(hostPage.locator('#call-state')).toHaveText('P2P CALL CONNECTED', { timeout: 30000 });
      await expect(guestPage.locator('#call-state')).toHaveText('P2P CALL CONNECTED', { timeout: 30000 });
      await expect(hostPage.locator('.video-tile')).toHaveCount(2);
      await hostPage.getByRole('button', { name: 'Start recording' }).click();
      await expect(hostPage.locator('#record-state')).toContainText('Recording on this device');
      await expect(guestPage.locator('#record-state')).toContainText('Recording on this device');
      await new Promise(resolve => setTimeout(resolve, 3500));
      await b.setOffline(true);
      await new Promise(resolve => setTimeout(resolve, 2500));
      await expect(guestPage.locator('#record-state')).toContainText('Recording on this device');
      await hostPage.getByRole('button', { name: 'Stop recording', exact: true }).click();
      await expect(hostPage.locator('#record-state')).toContainText('Ready when you are');
      await expect(guestPage.locator('#record-state')).toContainText('Recording on this device');
      await b.setOffline(false);
      await expect(guestPage.locator('#record-state')).toContainText('Ready when you are', { timeout: 20000 });
      await expect.poll(async () => {
        const manifest = await (await hostPage.request.get(`${origin}/api/rooms/${browserRoom}/manifest`)).json();
        return manifest.recordings.filter((r: any) => r.status === 'complete').length;
      }, { timeout: 60000 }).toBe(4);
      assert.deepEqual(browserErrors, []);
      console.log('Two-browser P2P, offline capture, and bucket recovery passed');
    } finally { await browser.close(); }
  }
} finally { await mf.dispose(); }
await (await import('./clerk-worker-contract.ts')).clerkWorkerContract();
