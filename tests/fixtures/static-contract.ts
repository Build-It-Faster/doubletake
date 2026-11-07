import { strict as assert } from 'node:assert';
import { chromium, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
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
  await ctx.route(`https://${account}.r2.cloudflarestorage.com/**`, async route => {
    const request = route.request(), url = new URL(request.url());
    const key = decodeURIComponent(url.pathname.slice(bucket.length + 2));
    const headers: Record<string, string> = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Expose-Headers': 'ETag, Content-Length, x-amz-meta-sha256' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...headers, 'Access-Control-Allow-Methods': 'GET,HEAD,PUT', 'Access-Control-Allow-Headers': '*' } });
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
  });
  const p = await ctx.newPage(); p.on('pageerror', error => errors.push(error.message));
  await p.goto(base + '?studio=' + crypto.randomUUID());
  await expect(p.locator('#bucket-form')).toBeVisible();
  await expect(p.locator('#studio')).toBeHidden();
  await p.goto(base);
  await expect(p.getByRole('button', { name: 'Connect R2 bucket' })).toBeVisible();
  assert.equal(await p.getByText('Sign in with Clerk').count(), 0);
  await p.locator('#bucket-file').setInputFiles({ name: 'connection.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(connection)) });
  await expect(p.locator('#bucket-status')).toContainText('Connected:');
  await p.getByLabel('Session name').fill('Static Pages studio');
  await p.getByRole('button', { name: 'Create session' }).click();
  await expect(p.locator('#studio')).toBeVisible();
  assert.equal(new URL(p.url()).pathname, '/doubletake/'); assert.ok(new URL(p.url()).searchParams.has('studio'));
  await p.getByLabel('Your name').fill('Host');
  await p.getByRole('button', { name: 'Enter studio' }).click();
  await expect(p.locator('#in-studio')).toBeVisible({ timeout: 20000 });
  await p.getByRole('button', { name: 'Start recording' }).click();
  await expect(p.locator('#record-state')).toContainText('Recording on this device');
  await new Promise(resolve => setTimeout(resolve, 2500));
  await p.getByRole('button', { name: 'Stop recording', exact: true }).click();
  await expect(p.locator('#device-status-label')).toContainText('Upload complete', { timeout: 30000 });
  assert.ok([...loadedAssets, ...servedAssets].includes('pcm-worklet.js')); assert.ok([...loadedAssets, ...servedAssets].includes('mic-meter-worklet.js'));
  await p.reload();
  await expect(p.locator('#home')).toBeVisible(); await expect(p.locator('#bucket-secret')).toHaveValue('');
  const stored = await p.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
  assert.ok(!stored.includes(connection.secretAccessKey));
  assert.deepEqual(apiCalls, []); assert.deepEqual(errors, []);
  console.log('Static project-subpath routing, both AudioWorklets, capture/upload, reload recovery, and zero hosted API calls passed');
} finally { await browser.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
