import { strict as assert } from 'node:assert';
import { chromium, expect, type Route, type BrowserContext } from '@playwright/test';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
const servedAssets: string[] = [];
const isAsset = (asset: string) => ['index.html', 'record.html', 'app.js', 'record.js', 'style.css', 'pcm-worklet.js', 'mic-meter-worklet.js', 'sw.js'].includes(asset) || /^(?:(?:app|record)\.[a-f0-9]{16}\.js|style\.[a-f0-9]{16}\.css)$/.test(asset);
let legacyBuild = false;
const legacyWorker = (await readFile('src/client/sw.js', 'utf8')).replace("'record.html', ", '').replace("'__RECORD_ASSET__', ", '').replace('__APP_ASSET__', 'app.js').replace('__STYLE_ASSET__', 'style.css').replace('__BUILD_VERSION__', 'legacy-test');
const server = createServer(async (req, res) => {
  const path = new URL(req.url || '/', 'http://localhost').pathname;
  const asset = path === '/doubletake/' ? 'index.html' : path.startsWith('/doubletake/') ? path.slice('/doubletake/'.length) : '';
  if (!isAsset(asset)) { res.writeHead(404); res.end(); return; }
  servedAssets.push(asset);
  res.setHeader('Content-Type', asset.endsWith('.html') ? 'text/html' : asset.endsWith('.css') ? 'text/css' : 'text/javascript');
  res.setHeader('Cache-Control', 'no-cache');
  if (legacyBuild && asset === 'index.html') { res.end('<h1>Previous client</h1><script src="./app.js"></script>'); return; }
  if (legacyBuild && asset === 'app.js') { res.end('window.legacyClient = true;'); return; }
  if (legacyBuild && asset === 'sw.js') { res.end(legacyWorker); return; }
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
  // Reproduce an existing user's cache-first worker. A regular refresh must
  // load the new UI while the replacement worker waits and local data survives.
  legacyBuild = true;
  const upgradeContext = await browser.newContext({ serviceWorkers: 'allow' });
  const upgrade = await upgradeContext.newPage();
  await upgrade.goto(base);
  await upgrade.evaluate(async () => { await navigator.serviceWorker.register('./sw.js'); await navigator.serviceWorker.ready; });
  await upgrade.reload();
  assert.ok(await upgrade.evaluate(() => !!navigator.serviceWorker.controller));
  await upgrade.evaluate(async () => {
    const request = indexedDB.open('saved-media-sentinel', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('recordings');
    const db = await new Promise<IDBDatabase>(resolve => { request.onsuccess = () => resolve(request.result); });
    const tx = db.transaction('recordings', 'readwrite'); tx.objectStore('recordings').put('keep saved media', 'sentinel');
    await new Promise<void>(resolve => { tx.oncomplete = () => resolve(); }); db.close();
  });
  legacyBuild = false;
  await upgrade.reload();
  await expect(upgrade.getByLabel('Paste connection JSON')).toBeVisible();
  await expect.poll(() => upgrade.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.waiting)).toBe(true);
  assert.ok(await upgrade.evaluate(async () => (await (await caches.match('/doubletake/app.js'))!.text()).includes('legacyClient')));
  assert.equal(await upgrade.evaluate(async () => {
    const request = indexedDB.open('saved-media-sentinel');
    const db = await new Promise<IDBDatabase>(resolve => { request.onsuccess = () => resolve(request.result); });
    const read = db.transaction('recordings').objectStore('recordings').get('sentinel');
    const result = await new Promise(resolve => { read.onsuccess = () => resolve(read.result); }); db.close(); return result;
  }), 'keep saved media');
  await upgradeContext.close();

  const solo = await browser.newContext({ permissions: ['camera', 'microphone'] });
  await solo.addInitScript(() => { Reflect.deleteProperty(window, 'showSaveFilePicker'); });
  const soloRequests: string[] = [];
  solo.on('request', req => {
    const url = new URL(req.url());
    if (url.protocol !== 'blob:' && (url.origin !== origin || !url.pathname.startsWith('/doubletake/') || req.method() !== 'GET')) soloRequests.push(req.url());
  });
  const local = await solo.newPage();
  local.on('pageerror', error => errors.push(error.message));
  await local.setViewportSize({ width: 320, height: 720 });
  await local.goto(base);
  assert.ok(await local.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await local.getByText('Need to set up your bucket?', { exact: true }).click();
  await expect(local.getByText(`Allow ${origin} in your bucket’s CORS policy.`)).toBeVisible();
  await expect(local.getByRole('link', { name: 'Bucket setup guide' })).toHaveAttribute('href', /\/infra\/bring-your-own\/README\.md$/);
  await local.getByText('Need to set up your bucket?', { exact: true }).click();
  await expect(local.getByRole('link', { name: 'GitHub' })).toHaveAttribute('href', 'https://github.com/Build-It-Faster/doubletake');
  await local.getByRole('link', { name: 'Record on this device' }).click();
  await expect(local.getByRole('heading', { name: 'Record on this device' })).toBeVisible();
  const soloStart = local.getByRole('button', { name: 'Start recording' });
  await expect(soloStart).toBeInViewport();
  assert.ok((await soloStart.boundingBox())!.height >= 44);
  assert.ok(await local.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await local.screenshot({ path: '/tmp/doubletake-solo-320.png', fullPage: true });
  await expect(local.getByRole('link', { name: 'GitHub' })).toHaveAttribute('href', 'https://github.com/Build-It-Faster/doubletake');
  await local.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await local.reload();
  await expect.poll(() => local.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await solo.setOffline(true);
  await local.reload();
  await local.getByRole('button', { name: 'Start recording' }).click();
  await expect(local.getByRole('status')).toHaveText('Recording on this device…');
  await expect(local.locator('[data-mic-current]')).toHaveText(/\d/);
  await local.getByRole('button', { name: 'Stop recording' }).click();
  await expect(local.getByRole('heading', { name: 'Take 1 · WAV' })).toBeVisible();
  await local.reload();
  await local.getByRole('button', { name: 'Play WAV' }).click();
  await expect(local.locator('#local-playback audio')).toBeVisible();
  const wavDownload = local.waitForEvent('download');
  await local.getByRole('button', { name: 'Download WAV' }).click();
  const wav = await readFile(await (await wavDownload).path());
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.ok(wav.length > 44);
  await local.getByLabel('Capture', { exact: true }).selectOption('video');
  await local.getByRole('button', { name: 'Check microphone' }).click();
  await expect(local.getByRole('button', { name: 'Turn off preview' })).toBeVisible();
  await expect(local.locator('#local-playback')).toBeEmpty();
  await expect(local.locator('[data-mic-chart]')).toBeVisible();
  await expect(local.locator('[data-mic-current]')).toHaveText(/\d/);
  assert.ok(await local.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await local.screenshot({ path: '/tmp/doubletake-mic-check-320.png', fullPage: true });
  await local.getByText('Detailed mic levels').click();
  await expect(local.locator('[data-mic-chart]')).toBeHidden();
  assert.equal(await local.getByRole('heading', { name: /^Take 2/ }).count(), 0);
  await local.getByRole('button', { name: 'Turn off preview' }).click();
  await expect(local.getByRole('meter', { name: 'Microphone level' })).toBeHidden();
  await local.getByRole('button', { name: 'Start recording' }).click();
  await expect(local.getByRole('status')).toHaveText('Recording on this device…');
  await expect(local.locator('#local-preview')).toBeVisible();
  await expect.poll(() => local.locator('#local-video').evaluate(video => (video as HTMLVideoElement).currentTime)).toBeGreaterThan(0.25);
  await local.getByRole('button', { name: 'Stop recording' }).click();
  await expect(local.getByRole('heading', { name: 'Take 2 · original video' })).toBeVisible();
  const videoDownload = local.waitForEvent('download');
  await local.getByRole('button', { name: 'Download original video' }).click();
  assert.ok((await readFile(await (await videoDownload).path())).length > 1000);
  await local.evaluate(() => Object.defineProperty(MediaRecorder.prototype, 'ondataavailable', { set() {}, configurable: true }));
  await local.getByRole('button', { name: 'Start recording' }).click();
  await expect.poll(() => local.locator('#local-video').evaluate(video => (video as HTMLVideoElement).currentTime)).toBeGreaterThan(0.25);
  await local.getByRole('button', { name: 'Stop recording' }).click();
  await expect(local.getByRole('status')).toContainText('Only the WAV was saved');
  await expect(local.getByRole('heading', { name: 'Take 3 · WAV' })).toBeVisible();
  await local.getByRole('link', { name: 'Connect a bucket' }).click();
  await expect(local.getByLabel('Paste connection JSON')).toBeVisible();
  assert.deepEqual(soloRequests, [], 'Local demo requested non-static infrastructure');
  await solo.close();

  const ctx = await browser.newContext({ serviceWorkers: 'block', permissions: ['camera', 'microphone', 'clipboard-read', 'clipboard-write'] });
  await ctx.addInitScript(() => { Reflect.deleteProperty(window, 'showSaveFilePicker'); });
  ctx.setDefaultTimeout(15000);
  await ctx.route(origin + '/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/api/')) { apiCalls.push(url.pathname); return route.fulfill({ status: 404 }); }
    if (!url.pathname.startsWith('/doubletake/')) return route.fulfill({ status: 404 });
    const asset = url.pathname.slice('/doubletake/'.length) || 'index.html';
    if (!isAsset(asset)) return route.fulfill({ status: 404 });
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
  await p.setViewportSize({ width: 390, height: 844 });
  await p.goto(base + '?studio=' + crypto.randomUUID());
  await expect(p.locator('#connection-screen')).toBeVisible();
  await expect(p.locator('#bucket-form')).toBeHidden();
  await expect(p.locator('#studio')).toBeHidden();
  await p.goto(base);
  await expect(p.getByRole('button', { name: 'Connect pasted JSON' })).toBeVisible();
  await expect(p.locator('#device-status')).toBeHidden();
  assert.equal(await p.getByText('Sign in with Clerk').count(), 0);
  await p.locator('#bucket-file').setInputFiles({ name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from(`{"secretAccessKey":"${connection.secretAccessKey}`) });
  await expect(p.locator('#notice-message')).toHaveText('Connection file is not valid JSON.');
  await p.getByLabel('Paste connection JSON').fill(`{"secretAccessKey":"${connection.secretAccessKey}`);
  await p.getByRole('button', { name: 'Connect pasted JSON' }).click();
  await expect(p.locator('#notice-message')).toHaveText('Connection JSON is not valid JSON.');
  await p.locator('#bucket-file').setInputFiles({ name: 'connection.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(connection)) });
  await expect(p.locator('#bucket-status')).toContainText('Connected:');
  await expect(p.locator('#bucket-json')).toHaveValue('');
  await expect(p.locator('#connection-screen')).toBeHidden();
  await expect(p.locator('#sessions-heading')).toBeVisible();
  await expect(p.locator('#sessions-heading')).toBeFocused();
  await expect(p.getByRole('button', { name: 'Create session', exact: true })).toBeInViewport();
  for (const width of [320, 390, 768, 1280]) {
    await p.setViewportSize({ width, height: 844 });
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Sessions overflow at ${width}px`);
    await expect(p.locator('#connection-screen')).toBeHidden();
  }
  await p.screenshot({ path: '/tmp/doubletake-sessions-desktop.png', fullPage: true });
  await p.setViewportSize({ width: 390, height: 844 });
  await p.screenshot({ path: '/tmp/doubletake-sessions-mobile.png', fullPage: true });
  // A transient bucket outage stays on Sessions rather than returning to login.
  disconnected.add(ctx); await ctx.setOffline(true);
  await p.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(p.getByText('Could not refresh your sessions.', { exact: false })).toBeVisible();
  await expect(p.locator('#connection-screen')).toBeHidden();
  await ctx.setOffline(false); disconnected.delete(ctx);
  await p.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(p.getByText('Could not refresh your sessions.', { exact: false })).toBeHidden();
  await p.getByLabel('Session name').fill('Static Pages studio');
  await p.getByRole('button', { name: 'Create session' }).click();
  await expect(p.locator('#studio')).toBeVisible();
  assert.equal(new URL(p.url()).pathname, '/doubletake/'); assert.ok(new URL(p.url()).searchParams.has('studio'));
  await expect(p.locator('#connection-screen')).toBeHidden();
  await expect(p.locator('#studio-name')).toBeFocused();
  await expect(p.getByRole('button', { name: 'Enter studio' })).toBeInViewport();
  await p.screenshot({ path: '/tmp/doubletake-preflight-mobile.png', fullPage: true });
  // Closing/reopening is available before joining and must retain media nodes.
  await p.locator('#preview-video').evaluate(video => { (window as typeof window & { originalPreview: Element }).originalPreview = video; });
  await p.locator('.session-menu > summary').click();
  await p.getByRole('button', { name: 'Close studio', exact: true }).click();
  await expect(p.locator('#closed-notice')).toBeVisible();
  await expect(p.getByRole('button', { name: 'Enter studio' })).toBeDisabled();
  await p.locator('#closed-notice').getByRole('button', { name: 'Reopen studio' }).click();
  await expect(p.locator('#closed-notice')).toBeHidden();
  assert.ok(await p.locator('#preview-video').evaluate(video => video === (window as typeof window & { originalPreview: Element }).originalPreview));
  // A host can invite someone without granting camera/microphone access.
  await p.getByRole('button', { name: 'Copy guest invite' }).click();
  await expect(p.locator('#notice-message')).toContainText('Guest invite copied');
  const inviteURL = await p.evaluate(() => navigator.clipboard.readText());
  const invite = JSON.parse(Buffer.from(new URLSearchParams(new URL(inviteURL).hash.slice(1)).get('bucket')!, 'base64').toString());
  assert.ok(!JSON.stringify(invite).includes(connection.secretAccessKey));
  assert.equal(new URL(inviteURL).pathname, '/doubletake/');
  await p.getByRole('button', { name: 'Check camera & microphone', exact: true }).click();
  await expect(p.getByText('Devices checked', { exact: true })).toBeVisible();
  const micDetails = p.locator('#preflight-gain-details');
  await expect(micDetails.locator('[data-mic-chart]')).toBeVisible();
  await micDetails.getByText('Detailed mic levels').click();
  await expect(micDetails.locator('[data-mic-chart]')).toBeHidden();
  assert.ok(await p.locator('#preview-video').evaluate((video: HTMLVideoElement) => !!video.srcObject));
  await p.getByLabel('Your name').fill('Host');
  await p.getByRole('button', { name: 'Enter studio' }).click();
  await expect(p.locator('#in-studio')).toBeVisible({ timeout: 20000 });
  await expect(p.locator('#nav-sessions')).toBeDisabled();
  const guestContext = await browser.newContext({ serviceWorkers: 'block', permissions: ['camera', 'microphone'] });
  guestContext.setDefaultTimeout(15000);
  await guestContext.addInitScript(() => {
    const tracked = window as typeof window & { callTracks: MediaStreamTrack[] }; tracked.callTracks = [];
    const clone = MediaStreamTrack.prototype.clone;
    MediaStreamTrack.prototype.clone = function () { const track = clone.call(this); tracked.callTracks.push(track); return track; };
  });
  await guestContext.route(`https://${account}.r2.cloudflarestorage.com/**`, bucketRoute);
  const guest = await guestContext.newPage(); guest.on('pageerror', error => errors.push(error.message));
  await guest.goto(inviteURL);
  await expect(guest.locator('#studio')).toBeVisible();
  await expect(guest.locator('#connection-screen')).toBeHidden();
  await expect(guest.getByText('No account or bucket setup needed.', { exact: false })).toBeVisible();
  assert.equal(new URL(guest.url()).hash, '');
  await guest.getByLabel('Your name').fill('Guest');
  const guestProfile = () => [...objects.entries()].find(([key]) => key.endsWith(`/participants/${invite.participant}/profile.json`))?.[1];
  const beforeDeniedJoin = guestProfile();
  await guest.evaluate(() => Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
    configurable: true,
    value: async () => { throw new DOMException('Permission denied', 'NotAllowedError'); },
  }));
  await guest.getByRole('button', { name: 'Enter studio' }).click();
  await expect(guest.locator('#notice-message')).toContainText('Allow microphone or camera access');
  assert.equal(guestProfile(), beforeDeniedJoin);
  await guest.evaluate(() => Reflect.deleteProperty(navigator.mediaDevices, 'getUserMedia'));
  await guest.getByRole('button', { name: 'Enter studio' }).click();
  await expect(guest.locator('#in-studio')).toBeVisible({ timeout: 20000 });
  await expect(p.locator('#call-state')).toHaveText('Call connected', { timeout: 30000 });
  await expect(guest.locator('#call-state')).toHaveText('Call connected', { timeout: 30000 });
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
  await expect(guest.locator('#device-status-label')).toContainText('Waiting for internet');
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
  const hostTracks = p.locator('.take-person').filter({ has: p.getByRole('heading', { name: 'Host', exact: true }) });
  await hostTracks.getByRole('button', { name: 'Play WAV', exact: true }).click();
  await expect(p.locator('#recording-playback')).toBeVisible();
  await expect(p.locator('#playback-status')).toContainText('Playing from this device');
  await p.getByRole('button', { name: 'Close recording preview' }).click();
  const hostDownload = p.waitForEvent('download');
  await hostTracks.getByRole('button', { name: 'Download WAV', exact: true }).click();
  assert.equal((await readFile(await (await hostDownload).path())).toString('ascii', 0, 4), 'RIFF');
  await p.locator('.session-menu > summary').click();
  const timingDownload = p.waitForEvent('download');
  await p.getByRole('button', { name: 'Download timing manifest' }).click();
  const manifest = JSON.parse(await readFile(await (await timingDownload).path(), 'utf8'));
  assert.equal(manifest.takes.length, 1);
  assert.equal(manifest.recordings.length, 4);
  await p.getByRole('tab', { name: 'Takes' }).focus(); await p.keyboard.press('Home');
  await expect(p.getByRole('tab', { name: 'Studio' })).toBeFocused();
  await expect(p.locator('#studio-screen')).toBeVisible();
  await p.setViewportSize({ width: 1280, height: 900 });
  await p.screenshot({ path: '/tmp/doubletake-foldkit-desktop.png', fullPage: true });
  await p.setViewportSize({ width: 390, height: 844 });
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await p.screenshot({ path: '/tmp/doubletake-foldkit-mobile.png', fullPage: true });
  assert.ok([...loadedAssets, ...servedAssets].includes('pcm-worklet.js')); assert.ok([...loadedAssets, ...servedAssets].includes('mic-meter-worklet.js'));
  await p.reload();
  await expect(p.locator('#home')).toBeVisible(); await expect(p.locator('#bucket-secret')).toHaveValue('');
  await p.screenshot({ path: '/tmp/doubletake-paste-json-mobile.png', fullPage: true });
  const stored = await p.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  assert.ok(!stored.includes(connection.secretAccessKey));
  await p.locator('#device-status > summary').click();
  await expect(p.getByRole('button', { name: 'Preview local', exact: true })).toHaveCount(2);
  disconnected.add(ctx); await ctx.setOffline(true);
  await p.locator('.recovery-row').filter({ hasText: 'WAV' }).getByRole('button', { name: 'Preview local', exact: true }).click();
  await expect(p.locator('#playback-status')).toContainText('Playing from this device');
  await p.getByRole('button', { name: 'Close recording preview' }).click();
  await ctx.setOffline(false); disconnected.delete(ctx);
  await p.locator('#device-status > summary').click();
  await p.getByLabel('Paste connection JSON').fill(JSON.stringify(connection));
  await p.getByRole('button', { name: 'Connect pasted JSON' }).click();
  await expect(p.locator('#studio')).toBeVisible();
  await expect(p.locator('#bucket-json')).toHaveValue('');
  await expect(p.locator('#bucket-secret')).toHaveValue('');
  await guest.reload();
  await expect(guest.locator('#home')).toBeVisible();
  await expect(guest.locator('#bucket-secret')).toHaveValue('');
  // Reopening the same private invite restores the guest's upload identity.
  await guest.goto(inviteURL); await expect(guest.locator('#studio')).toBeVisible();
  await expect(guest.getByLabel('Your name')).toHaveValue('Guest');
  await guest.getByRole('button', { name: 'Enter studio' }).click();
  await expect(guest.locator('#in-studio')).toBeVisible();
  await guest.getByRole('button', { name: 'Leave studio' }).click();
  await expect(guest.locator('#takes-screen')).toBeVisible();
  await expect(guest.locator('#in-studio')).toBeHidden();
  await expect(guest.locator('#videos')).toBeEmpty();
  await expect.poll(() => guest.evaluate(() => (window as typeof window & { callTracks: MediaStreamTrack[] }).callTracks.every(track => track.readyState === 'ended'))).toBe(true);
  assert.equal(await guest.locator('#preview-video').evaluate((video: HTMLVideoElement) => video.srcObject), null);
  const expired = { ...invite, expires: Date.now() - 1000 };
  await guest.goto(base + '?studio=' + crypto.randomUUID() + '#bucket=' + encodeURIComponent(Buffer.from(JSON.stringify(expired)).toString('base64')));
  await expect(guest.locator('#connection-screen')).toBeVisible();
  await expect(guest.locator('#notice-message')).toContainText('invalid or expired');
  await expect(guest.locator('#device-status')).toBeVisible();
  await guest.getByRole('button', { name: 'On this device', exact: true }).click();
  await expect(guest.getByRole('button', { name: 'Preview local', exact: true })).toHaveCount(2);
  await p.getByRole('button', { name: 'Doubletake home' }).click();
  await expect(p.locator('#sessions-heading')).toBeVisible();
  await expect(p.locator('#connection-screen')).toBeHidden();
  await p.getByRole('button', { name: 'Review takes: Static Pages studio' }).click();
  await expect(p.locator('#takes-screen')).toBeVisible();
  await expect(p.locator('#in-studio')).toBeHidden();
  await p.getByRole('button', { name: 'Doubletake home' }).click();
  await p.locator('#connection-settings > summary').click();
  await p.getByRole('button', { name: 'Disconnect bucket' }).click();
  await expect(p.locator('#connection-screen')).toBeVisible();
  await expect(p.locator('#sessions-screen')).toBeHidden();
  await expect(p.locator('#bucket-json')).toHaveValue('');
  await expect(p.locator('#device-status')).toBeVisible();
  assert.equal(await p.locator('#device-status').evaluate(el => getComputedStyle(el).position), 'static');
  assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await p.getByText('Enter keys manually', { exact: true }).click();
  await p.getByLabel('Cloudflare account ID').fill(connection.accountId);
  await p.getByLabel('R2 bucket', { exact: true }).fill(connection.bucket);
  await p.getByLabel('Studio folder').fill(connection.prefix);
  await p.getByLabel('Access key ID').fill(connection.accessKeyId);
  await p.getByLabel('Secret access key').fill(connection.secretAccessKey);
  await p.getByRole('button', { name: 'Connect R2 bucket', exact: true }).click();
  await expect(p.locator('#sessions-heading')).toBeVisible();
  await expect(p.locator('#bucket-secret')).toHaveValue('');
  assert.deepEqual(apiCalls, []); assert.deepEqual(errors, []);
  console.log('Foldkit: Pages subpath, scoped guest credentials, two-browser P2P, offline capture/upload recovery, playback, keyboard tabs, mobile layout and zero hosted API calls passed');
} finally { await browser.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
