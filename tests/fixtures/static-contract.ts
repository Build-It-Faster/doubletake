import { strict as assert } from 'node:assert';
import { chromium, expect, type Route, type BrowserContext } from '@playwright/test';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
const servedAssets: string[] = [];
const server = createServer(async (req, res) => {
  const path = new URL(req.url || '/', 'http://localhost').pathname;
  const asset = path === '/doubletake/' ? 'index.html' : path.startsWith('/doubletake/') ? path.slice('/doubletake/'.length) : '';
  if (!['index.html', 'app.js', 'style.css', 'pcm-worklet.js', 'mic-meter-worklet.js', 'sw.js'].includes(asset)) { res.writeHead(404); res.end(); return; }
  servedAssets.push(asset);
  res.setHeader('Content-Type', asset.endsWith('.html') ? 'text/html' : asset.endsWith('.css') ? 'text/css' : 'text/javascript');
  res.end(await readFile('dist/' + asset));
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`, base = origin + '/doubletake/';
const account = 'a'.repeat(32), bucket = 'test-bucket';
const connection = { accountId: account, bucket, prefix: 'test', accessKeyId: 'static-test-access', secretAccessKey: 'static-test-secret' };
const objects = new Map<string, { body: Buffer; etag: string; checksum: string | undefined }>();
const browser = await chromium.launch({ headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
const errors: string[] = [], apiCalls: string[] = [], loadedAssets: string[] = [];
const disconnected = new Set<BrowserContext>();
try {
  const ctx = await browser.newContext({ serviceWorkers: 'block', permissions: ['camera', 'microphone', 'clipboard-read', 'clipboard-write'] });
  await ctx.route(origin + '/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/api/')) { apiCalls.push(url.pathname); return route.fulfill({ status: 404 }); }
    if (!url.pathname.startsWith('/doubletake/')) return route.fulfill({ status: 404 });
    const asset = url.pathname.slice('/doubletake/'.length) || 'index.html';
    if (!['index.html', 'app.js', 'style.css', 'pcm-worklet.js', 'mic-meter-worklet.js', 'sw.js'].includes(asset)) return route.fulfill({ status: 404 });
    loadedAssets.push(asset);
    await route.fulfill({ path: 'dist/' + asset, contentType: asset.endsWith('.html') ? 'text/html' : asset.endsWith('.css') ? 'text/css' : 'text/javascript' });
  });
  const bucketRoute = async (route: Route) => {
    if (disconnected.has(route.request().frame().page().context())) return route.abort('internetdisconnected');
    const request = route.request(), url = new URL(request.url());
    const key = decodeURIComponent(url.pathname.slice(bucket.length + 2));
    const headers: Record<string, string> = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'ETag, Content-Length, x-amz-meta-sha256' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...headers, 'Access-Control-Allow-Methods': 'GET,HEAD,PUT', 'Access-Control-Allow-Headers': '*' } });
    const token = request.headers()['x-amz-security-token'] || url.searchParams.get('X-Amz-Security-Token');
    if (token) {
      const jwt = Buffer.from(token, 'base64').toString().slice(4), [header, payload, signature] = jwt.split('.');
      assert.equal(signature, createHmac('sha256', connection.secretAccessKey).update(header + '.' + payload).digest('base64url'));
      const policy = JSON.parse(Buffer.from(payload!, 'base64url').toString());
      const action = url.searchParams.has('list-type') ? 'ListObjectsV2' : request.method() === 'PUT' ? 'PutObject' : request.method() === 'HEAD' ? 'HeadObject' : 'GetObject';
      const path = action === 'ListObjectsV2' ? url.searchParams.get('prefix') || '' : key;
      if (policy.exp * 1000 < Date.now() || policy.bucket !== bucket || !policy.actions.includes(action) || !policy.paths.prefixPaths.some((prefix: string) => path.startsWith(prefix))) return route.fulfill({ status: 403, headers });
    }
    if (url.searchParams.has('list-type')) {
      const prefix = url.searchParams.get('prefix') || '';
      const keys = [...objects.keys()].filter(key => key.startsWith(prefix));
      return route.fulfill({ headers: { ...headers, 'Content-Type': 'application/xml' }, body: `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map(k => `<Contents><Key>${k}</Key></Contents>`).join('')}</ListBucketResult>` });
    }
    const previous = objects.get(key), h = request.headers();
    if (request.method() === 'PUT') {
      if (h['if-none-match'] === '*' && previous || h['if-match'] && h['if-match'] !== previous?.etag) return route.fulfill({ status: 412, headers });
      const body = request.postDataBuffer() || Buffer.alloc(0), etag = '"' + createHash('md5').update(body).digest('hex') + '"';
      objects.set(key, { body, etag, checksum: h['x-amz-meta-sha256'] });
      return route.fulfill({ headers: { ...headers, ETag: etag } });
    }
    if (!previous) return route.fulfill({ status: 404, headers });
    headers.ETag = 'W/' + previous.etag; // Exercise Cloudflare's weak transfer ETag behavior.
    headers['Content-Length'] = String(previous.body.length);
    if (previous.checksum) headers['x-amz-meta-sha256'] = previous.checksum;
    return route.fulfill({ headers, body: request.method() === 'HEAD' ? undefined : previous.body });
  };
  await ctx.route(`https://${account}.r2.cloudflarestorage.com/**`, bucketRoute);
  const p = await ctx.newPage(); p.on('pageerror', error => errors.push(error.message));
  await p.goto(base + '?studio=' + crypto.randomUUID());
  await expect(p.locator('#bucket-form')).toBeVisible();
  await expect(p.locator('#studio')).toBeHidden();
  await p.goto(base);
  await expect(p.getByRole('button', { name: 'Connect R2 bucket' })).toBeVisible();
  assert.equal(await p.getByText('Sign in with Clerk').count(), 0);
  await p.locator('#bucket-file').setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from(`{"secretAccessKey":"${connection.secretAccessKey}`) });
  await expect(p.locator('#notice-message')).toHaveText('Connection file is not valid JSON.');
  await p.locator('#bucket-file').setInputFiles({ name: 'connection.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(connection)) });
  await expect(p.locator('#bucket-status')).toContainText('Connected:');
  await p.getByRole('button', { name: 'Dismiss notification' }).click();
  await p.getByLabel('Session name').fill('Static Pages studio');
  await p.getByRole('button', { name: 'Create session' }).click();
  await expect(p.locator('#studio')).toBeVisible();
  assert.equal(new URL(p.url()).pathname, '/doubletake/'); assert.ok(new URL(p.url()).searchParams.has('studio'));
  await p.getByLabel('Your name').fill('Host');
  await p.getByRole('button', { name: 'Enter studio' }).click();
  await expect(p.locator('#in-studio')).toBeVisible({ timeout: 20000 });
  await p.getByRole('button', { name: 'Copy guest invite' }).click();
  await expect(p.locator('#notice-message')).toContainText('Guest invite copied');
  const inviteURL = await p.evaluate(() => navigator.clipboard.readText());
  const invite = JSON.parse(Buffer.from(new URLSearchParams(new URL(inviteURL).hash.slice(1)).get('bucket')!, 'base64').toString());
  assert.ok(!JSON.stringify(invite).includes(connection.secretAccessKey));
  assert.equal(new URL(inviteURL).pathname, '/doubletake/');
  const guestContext = await browser.newContext({ serviceWorkers: 'block', permissions: ['camera', 'microphone'] });
  await guestContext.addInitScript(() => {
    const tracked = window as typeof window & { callTracks: MediaStreamTrack[] }; tracked.callTracks = [];
    const clone = MediaStreamTrack.prototype.clone;
    MediaStreamTrack.prototype.clone = function () { const track = clone.call(this); tracked.callTracks.push(track); return track; };
  });
  await guestContext.route(`https://${account}.r2.cloudflarestorage.com/**`, bucketRoute);
  const guest = await guestContext.newPage(); guest.on('pageerror', error => errors.push(error.message));
  await guest.goto(inviteURL);
  await expect(guest.locator('#studio')).toBeVisible();
  assert.equal(new URL(guest.url()).hash, '');
  await guest.getByLabel('Your name').fill('Guest');
  await guest.getByRole('button', { name: 'Enter studio' }).click();
  await expect(guest.locator('#in-studio')).toBeVisible({ timeout: 20000 });
  await expect(p.locator('#call-state')).toHaveText('P2P CALL CONNECTED', { timeout: 30000 });
  await expect(guest.locator('#call-state')).toHaveText('P2P CALL CONNECTED', { timeout: 30000 });
  assert.equal(await guest.locator('#record').count(), 0);
  await p.getByRole('button', { name: 'Start recording' }).click();
  await expect(p.locator('#record-state')).toContainText('Recording on this device');
  await expect(guest.locator('#record-state')).toContainText('Recording on this device');
  // An unreachable bucket must never stop capture. Stop locally offline, then
  // reconnect and let the outbox finish using only the guest's scoped keys.
  await guestContext.setOffline(true);
  disconnected.add(guestContext);
  await expect(guest.locator('#record-state')).toContainText('Recording on this device');
  await new Promise(resolve => setTimeout(resolve, 2500));
  await guest.getByRole('button', { name: 'Stop my recording' }).click();
  await expect(guest.locator('#record-state')).toContainText('Local recorder stopped');
  await guestContext.setOffline(false);
  disconnected.delete(guestContext);
  await p.getByRole('button', { name: 'Stop recording', exact: true }).click();
  await expect(p.locator('#device-status-label')).toContainText('Upload complete', { timeout: 30000 });
  await expect(guest.locator('#device-status-label')).toContainText('Upload complete', { timeout: 30000 });
  for (const page of [p, guest]) {
    const persisted = await page.evaluate(async () => {
      const request = indexedDB.open('doubletake-v1');
      const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
      try {
        const values = await Promise.all([...db.objectStoreNames].map(name => new Promise<unknown[]>((resolve, reject) => {
          const query = db.transaction(name).objectStore(name).getAll(); query.onsuccess = () => resolve(query.result); query.onerror = () => reject(query.error);
        })));
        return JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, values });
      } finally { db.close(); }
    });
    for (const secret of [connection.secretAccessKey, invite.read.secretAccessKey, invite.write.secretAccessKey, invite.read.sessionToken, invite.write.sessionToken]) assert.ok(!persisted.includes(secret));
  }
  const guestSources = [...objects.keys()].filter(key => key.includes(`/sources/${invite.participant}/`) && key.endsWith('manifest.json'));
  assert.equal(guestSources.length, 2);
  await p.getByRole('tab', { name: 'Takes' }).click();
  await expect(p.locator('#tracks .track-row')).toHaveCount(4, { timeout: 15000 });
  await p.locator('.take-person').filter({ has: p.getByRole('heading', { name: 'Host', exact: true }) }).getByRole('button', { name: 'Play WAV', exact: true }).click();
  await expect(p.locator('#recording-playback')).toBeVisible();
  await expect(p.locator('#playback-status')).toContainText('Playing from this device');
  await p.getByRole('button', { name: 'Close recording preview' }).click();
  await p.getByRole('tab', { name: 'Takes' }).focus(); await p.keyboard.press('Home');
  await expect(p.getByRole('tab', { name: 'Studio' })).toBeFocused();
  await expect(p.locator('#studio-screen')).toBeVisible();
  await p.screenshot({ path: '/tmp/doubletake-foldkit-desktop.png', fullPage: true });
  await p.setViewportSize({ width: 390, height: 844 });
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await p.screenshot({ path: '/tmp/doubletake-foldkit-mobile.png', fullPage: true });
  assert.ok([...loadedAssets, ...servedAssets].includes('pcm-worklet.js')); assert.ok([...loadedAssets, ...servedAssets].includes('mic-meter-worklet.js'));
  await p.reload();
  await expect(p.locator('#home')).toBeVisible(); await expect(p.locator('#bucket-secret')).toHaveValue('');
  const stored = await p.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  assert.ok(!stored.includes(connection.secretAccessKey));
  await p.locator('#device-status > summary').click();
  await expect(p.getByRole('button', { name: 'Preview local', exact: true })).toHaveCount(2);
  disconnected.add(ctx); await ctx.setOffline(true);
  await p.locator('.recovery-row').filter({ hasText: 'WAV' }).getByRole('button', { name: 'Preview local', exact: true }).click();
  await expect(p.locator('#playback-status')).toContainText('Playing from this device');
  await p.getByRole('button', { name: 'Close recording preview' }).click();
  await ctx.setOffline(false); disconnected.delete(ctx);
  await guest.reload();
  await expect(guest.locator('#home')).toBeVisible();
  await expect(guest.locator('#bucket-secret')).toHaveValue('');
  // Reopening the same private invite restores the guest's upload identity.
  await guest.goto(inviteURL); await expect(guest.locator('#studio')).toBeVisible();
  await expect(guest.getByLabel('Your name')).toHaveValue('Guest');
  await guest.getByRole('button', { name: 'Enter studio' }).click();
  await expect(guest.locator('#in-studio')).toBeVisible();
  await guest.getByRole('button', { name: 'Leave studio' }).click();
  await expect(guest.locator('#greenroom')).toBeVisible();
  await expect(guest.locator('#videos')).toBeEmpty();
  await expect.poll(() => guest.evaluate(() => (window as typeof window & { callTracks: MediaStreamTrack[] }).callTracks.every(track => track.readyState === 'ended'))).toBe(true);
  assert.equal(await guest.locator('#preview-video').evaluate((video: HTMLVideoElement) => video.srcObject), null);
  assert.deepEqual(apiCalls, []); assert.deepEqual(errors, []);
  console.log('Foldkit: Pages subpath, scoped guest credentials, two-browser P2P, offline capture/upload recovery, playback, keyboard tabs, mobile layout and zero hosted API calls passed');
} finally { await browser.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
