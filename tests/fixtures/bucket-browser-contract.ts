// Opt-in against a private test prefix. Never logs provider credentials or invitations.
import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { chromium, expect } from '@playwright/test';
import { AwsClient } from 'aws4fetch';
import { connectionInput } from '../../src/shared/bucket-connection';

const file = process.env.BUCKET_TEST_CONNECTION_FILE;
if (!file) throw new Error('Supply BUCKET_TEST_CONNECTION_FILE containing a private test-bucket connection.');
const connection = connectionInput.parse(JSON.parse(readFileSync(file, 'utf8')));
if (!connection.prefix.startsWith('test-bucket-')) throw new Error('Live contract requires an isolated test-bucket- prefix.');
connection.prefix += '/' + crypto.randomUUID();
const origin = 'https://studio.example.com';
const browser = await chromium.launch({ headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
const errors: string[] = [];
async function page() {
  const ctx = await browser.newContext({ permissions: ['camera', 'microphone', 'clipboard-read', 'clipboard-write'], serviceWorkers: 'block' });
  await ctx.route(origin + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/')) {
      if (path === '/api/config') return route.fulfill({ json: { authProvider: 'clerk', authenticated: false, clerkConfigured: false } });
      return route.fulfill({ status: 503, json: { error: 'Hosted service deliberately unavailable in bucket contract.' } });
    }
    const asset = path.startsWith('/studio/') || path === '/' ? 'index.html' : path.slice(1);
    if (!['index.html', 'app.js', 'style.css', 'pcm-worklet.js', 'mic-meter-worklet.js', 'sw.js'].includes(asset)) return route.abort();
    await route.fulfill({ path: 'dist/' + asset, contentType: asset.endsWith('.html') ? 'text/html' : asset.endsWith('.css') ? 'text/css' : 'application/javascript' });
  });
  const p = await ctx.newPage(); p.on('pageerror', e => errors.push(e.message));
  return { ctx, p };
}
async function connect(p: import('@playwright/test').Page) {
  for (const [id, value] of Object.entries({ 'bucket-account': connection.accountId, 'bucket-name': connection.bucket, 'bucket-prefix': connection.prefix, 'bucket-access': connection.accessKeyId, 'bucket-secret': connection.secretAccessKey })) await p.locator('#' + id).fill(value);
  await p.getByRole('button', { name: 'Connect R2 bucket' }).click();
}
async function persistedSecrets(p: import('@playwright/test').Page) {
  const stored = await p.evaluate(async () => {
    const request = indexedDB.open('doubletake-v1');
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    const values = [];
    for (const name of ['identities', 'recordings']) {
      const req = db.transaction(name).objectStore(name).getAll();
      values.push(await new Promise(resolve => { req.onsuccess = () => resolve(req.result); }));
    }
    return JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, values });
  });
  assert.ok(!stored.includes(connection.secretAccessKey), 'Provider secret persisted');
  assert.ok(!stored.includes(connection.accessKeyId), 'Provider access key persisted');
  assert.ok(!stored.includes('sessionToken'), 'Temporary credential persisted');
}
try {
  const host = await page(), guest = await page();
  await host.p.goto(origin); await connect(host.p);
  await expect(host.p.locator('#bucket-status')).toContainText('Connected:', { timeout: 15000 });
  await expect(host.p.locator('#bucket-secret')).toHaveValue('');
  await host.p.getByLabel('Session name').fill('Direct bucket contract');
  await host.p.getByRole('button', { name: 'Create session' }).click();
  await host.p.getByLabel('Your name').fill('Bucket host');
  await host.p.getByRole('button', { name: 'Enter studio' }).click();
  await expect(host.p.locator('#in-studio')).toBeVisible({ timeout: 25000 });
  await host.p.getByRole('button', { name: 'Copy guest invite' }).click();
  await expect(host.p.locator('#notice-message')).toContainText('Guest invitation copied.', { timeout: 15000 });
  const invite = await host.p.evaluate(() => navigator.clipboard.readText());
  assert.ok(invite.includes('#bucket='), 'No scoped bucket invitation');
  const scope = JSON.parse(atob(new URLSearchParams(new URL(invite).hash.slice(1)).get('bucket')!));
  const client = new AwsClient({ ...scope.write, region: 'auto', service: 's3', retries: 0 });
  const base = `https://${connection.accountId}.r2.cloudflarestorage.com/${connection.bucket}/${connection.prefix}/_studio/v1/rooms/${scope.room}/`;
  const denied = await client.fetch(base + 'public/control.json', { method: 'PUT', body: '{}' });
  assert.equal(denied.status, 403, 'Guest could write host controls');
  assert.equal((await client.fetch(base + `sources/${crypto.randomUUID()}/private.json`)).status, 403, 'Guest could read another source');
  await guest.p.goto(invite);
  await expect(guest.p.locator('#greenroom')).toBeVisible({ timeout: 15000 });
  assert.ok(new URL(guest.p.url()).hash === '', 'Invitation fragment was not consumed');
  await guest.p.getByLabel('Your name').fill('Bucket guest');
  await guest.p.getByRole('button', { name: 'Enter studio' }).click();
  await expect(guest.p.locator('#in-studio')).toBeVisible({ timeout: 25000 });
  await expect(host.p.locator('#call-state')).toHaveText('P2P CALL CONNECTED', { timeout: 45000 });
  await expect(guest.p.locator('#call-state')).toHaveText('P2P CALL CONNECTED', { timeout: 45000 });
  await expect(host.p.locator('#people-summary')).toContainText('2');
  await host.p.getByRole('button', { name: 'Start recording' }).click();
  await expect(guest.p.locator('#record-state')).toContainText('Recording on this device', { timeout: 15000 });
  await new Promise(resolve => setTimeout(resolve, 2500));
  await guest.ctx.setOffline(true);
  await new Promise(resolve => setTimeout(resolve, 2500));
  await host.p.getByRole('button', { name: 'Stop recording', exact: true }).click();
  await expect(guest.p.locator('#record-state')).toContainText('Recording on this device');
  await guest.ctx.setOffline(false);
  await expect(guest.p.locator('#record-state')).toContainText('Ready when you are', { timeout: 20000 });
  await expect(host.p.locator('#device-status-label')).toContainText('Upload complete', { timeout: 60000 });
  await expect(guest.p.locator('#device-status-label')).toContainText('Upload complete', { timeout: 60000 });
  await expect(host.p.locator('#call-state')).toHaveText('P2P CALL CONNECTED', { timeout: 45000 });
  await expect(guest.p.locator('#call-state')).toHaveText('P2P CALL CONNECTED', { timeout: 45000 });
  await persistedSecrets(host.p); await persistedSecrets(guest.p);
  await host.p.reload();
  await expect(host.p.locator('#home')).toBeVisible({ timeout: 15000 });
  await expect(host.p.locator('#bucket-secret')).toHaveValue('');
  await connect(host.p);
  await expect(host.p.locator('#studio')).toBeVisible({ timeout: 20000 });
  await host.p.getByRole('tab', { name: /Takes/ }).click();
  await expect(host.p.locator('#tracks')).toContainText('Bucket guest', { timeout: 20000 });
  await host.p.locator('#nav-sessions').click();
  await expect(host.p.locator('#bucket-status')).toContainText('Connected:');
  await host.p.getByRole('link', { name: 'Review 1 takes: Direct bucket contract' }).click();
  await expect(host.p.locator('#takes-screen')).toBeVisible();
  await expect(host.p.locator('#tracks')).toContainText('Bucket guest', { timeout: 20000 });
  assert.deepEqual(errors, []);
  console.log('Live R2 direct login, scoped guest permissions, two-peer call, offline capture, upload recovery, reconnect, and memory-only credentials passed');
} finally { await browser.close(); }
