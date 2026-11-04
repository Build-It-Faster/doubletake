import { strict as assert } from 'node:assert';
import { generateKeyPair, exportSPKI, SignJWT } from 'jose';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

export async function clerkWorkerContract() {
  const origin = 'http://127.0.0.1:8798';
  const publishable = process.env.CLERK_UI_TEST_KEY || 'pk_live_' + Buffer.from('clerk.contract.test$').toString('base64');
  const issuer = 'https://' + Buffer.from(publishable.replace(/^pk_(test|live)_/, ''), 'base64').toString().replace(/\$$/, '');
  const keys = await generateKeyPair('RS256', { extractable: true });
  const token = (user: string) => new SignJWT({ sid: 'sess_worker_contract', azp: origin, v: 2 }).setProtectedHeader({ alg: 'RS256', kid: 'test' }).setIssuer(issuer).setSubject(user).setIssuedAt().setNotBefore(0).setExpirationTime('5m').sign(keys.privateKey);
  const mf = new Miniflare(convertV4MiniflareOptions({ name: 'clerk-contract', port: 8798, modules: true, scriptPath: '.worker-build/index.js', compatibilityDate: '2026-11-03', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { ROOMS: { className: 'RoomCoordinator', useSQLite: true } }, r2Buckets: ['CAPTURE_BUCKET'],
    bindings: { APP_ORIGIN: origin, AUTH_PROVIDER: 'clerk', CLERK_PUBLISHABLE_KEY: publishable, CLERK_SECRET_KEY: 'sk_test_contract_only', CLERK_JWT_KEY: await exportSPKI(keys.publicKey), CREDENTIAL_VAULT_KEY: 'contract-vault-key-not-production', CALL_PROVIDER: 'none', LOCAL_RELAY_ONLY: 'true', S3_PREFIX: 'clerk-contract/' },
  }));
  try {
    async function request(path: string, body?: unknown, auth?: string, extra: Record<string, string> = {}) {
      return mf.dispatchFetch(origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST', headers: { Origin: origin, ...(auth ? { Authorization: 'Bearer ' + auth } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    }
    const a = await token('user_worker_a'), b = await token('user_worker_b');
    assert.equal((await request('/connections')).status, 401);
    const connection = { accountId: 'a'.repeat(32), bucket: 'contract-bucket', prefix: 'studio', accessKeyId: 'test-access', secretAccessKey: 'test-provider-secret' };
    const saved = await request('/connections', { name: 'My bucket', connection }, a);
    assert.equal(saved.status, 201);
    const savedId = (await saved.json() as any).id;
    const summary = await (await request('/connections', undefined, a)).json() as any[];
    assert.equal(summary.length, 1); assert.ok(!JSON.stringify(summary).includes(connection.secretAccessKey));
    assert.deepEqual(await (await request('/connections', undefined, b)).json(), []);
    assert.equal((await request(`/connections/${savedId}/load`, {}, b)).status, 404);
    assert.deepEqual(await (await request(`/connections/${savedId}/load`, {}, a)).json(), { connection, ownerId: 'user_worker_a' });
    const bucket = await mf.getR2Bucket('CAPTURE_BUCKET');
    const encrypted = await bucket.list({ prefix: 'clerk-contract/_state/v1/connections/' });
    assert.equal(encrypted.objects.length, 1);
    const stored = await (await bucket.get(encrypted.objects[0].key))!.text();
    assert.ok(!stored.includes(connection.secretAccessKey)); assert.ok(!stored.includes(connection.accessKeyId));
    const envelope = JSON.parse(stored); envelope.envelope.ciphertext[0] ^= 1;
    await bucket.put(encrypted.objects[0].key, JSON.stringify(envelope));
    assert.equal((await request(`/connections/${savedId}/load`, {}, a)).status, 503);
    console.log('Clerk credential vault owner isolation and encryption/tamper checks passed');
    assert.equal((await request('/rooms')).status, 401);
    assert.equal((await request('/login', { password: 'any-old-password' })).status, 401);
    const created = await request('/rooms', { name: 'Clerk Worker contract' }, a); assert.equal(created.status, 201);
    const room = await created.json() as any, base = `/rooms/${room.id}`;
    assert.equal((await request(base + '/host-link', {}, b)).status, 403);
    assert.deepEqual(await (await request('/rooms', undefined, b)).json(), []);
    assert.equal((await request(base + '/join', { name: 'Host', capability: room.hostToken }, a)).status, 200);
    const guest = await (await request(base + '/join', { name: 'Guest', capability: room.guestToken })).json() as any;
    const guestHeaders = { 'X-Participant-Id': guest.participantId, 'X-Participant-Token': guest.token };
    assert.equal((await request(base, undefined, undefined, guestHeaders)).status, 200);
    assert.equal((await request(base + '/closed', { closed: true }, undefined, guestHeaders)).status, 403);
    await mf.unsafeEvictDurableObject('clerk-contract', 'RoomCoordinator', { name: `room:${room.id}` });
    assert.equal((await request(base + '/host-link', {}, a)).status, 200);
    console.log('Clerk Workerd authentication and durable owner isolation passed');
    if (process.env.CLERK_UI_TEST_KEY) {
      const { chromium, expect } = await import('@playwright/test');
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.goto(origin);
        await expect(page.getByRole('button', { name: 'Sign in with Clerk', exact: true })).toBeVisible({ timeout: 30000 });
        await page.getByRole('button', { name: 'Sign in with Clerk', exact: true }).click();
        await expect(page.locator('.cl-signIn-root')).toBeVisible({ timeout: 30000 });
        await expect(page.locator('.cl-signIn-root').getByRole('button', { name: /Google/ })).toBeVisible();
        assert.deepEqual(errors, []);
        console.log('Clerk development sign-in UI rendered under Worker CSP; no user created');
      } finally { await browser.close(); }
    }
  } finally { await mf.dispose(); }
}
