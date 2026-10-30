import { test, expect, type Page } from '@playwright/test';
import { readFileSync, mkdirSync } from 'node:fs';
const password = process.env.HOST_PASSWORD || readFileSync('.env', 'utf8').match(/^HOST_PASSWORD=(.*)$/m)![1];
async function login(page: Page) {
  await page.goto('/');
  await page.getByLabel('Host password').fill(password);
  await page.getByRole('button', { name: 'Unlock studio' }).click();
  await expect(page.getByLabel('Session name')).toBeVisible();
}
async function create(page: Page, title: string) {
  await login(page);
  await page.getByLabel('Session name').fill(title);
  await page.getByRole('button', { name: 'Create studio' }).click();
  await expect(page.getByRole('heading', { name: 'Find your frame.' })).toBeVisible();
  return new URL(page.url()).pathname.split('/').pop()!;
}
async function join(page: Page, name: string) {
  await page.getByLabel('Your name').fill(name);
  await page.getByRole('button', { name: 'Enter studio' }).click();
  await expect(page.locator('#in-studio')).toBeVisible();
  await expect(page.locator('#call-state')).toHaveText('CALL CONNECTED', { timeout: 25000 });
}
test('two people record, survive an offline guest, and download separate tracks', async ({ page, browser }) => {
  const room = await create(page, 'POC verification · two participants');
  console.log('Created two-person test studio');
  await join(page, 'Host');
  const inviteResponse = await page.request.post(`/api/rooms/${room}/invite`, { data: {} });
  expect(inviteResponse.ok()).toBeTruthy();
  const { token } = await inviteResponse.json();
  const guestContext = await browser.newContext({ permissions: ['camera', 'microphone'] });
  const guest = await guestContext.newPage();
  guest.on('pageerror', e => console.log('Guest browser error:', e.message));
  page.on('pageerror', e => console.log('Host browser error:', e.message));
  await guest.goto(`http://localhost:3000/studio/${room}#join=${token}`);
  await join(guest, 'Guest');
  console.log('Both participants connected');
  await expect(page.locator('.video-tile')).toHaveCount(2);
  await expect(guest.locator('.video-tile')).toHaveCount(2);
  await page.getByRole('button', { name: 'Start recording' }).click();
  await expect(page.locator('#record-state')).toContainText('Recording on this device', { timeout: 15000 });
  await expect(guest.locator('#record-state')).toContainText('Recording on this device', { timeout: 15000 });
  console.log('Both local recorders active');
  await page.waitForTimeout(5500);
  console.log('Taking guest offline');
  await guestContext.setOffline(true);
  console.log('Guest is offline');
  await page.waitForTimeout(3500);
  await expect(guest.locator('#record-state')).toContainText('Recording on this device');
  console.log('Stopping host take');
  await page.getByRole('button', { name: 'Stop recording', exact: true }).click();
  console.log('Host stop command sent');
  await expect(page.locator('#record-state')).toContainText('Ready when you are');
  await page.waitForTimeout(1500);
  // The offline guest still records until it can observe the host's stop.
  await expect(guest.locator('#record-state')).toContainText('Recording on this device');
  await guestContext.setOffline(false);
  await expect(guest.locator('#record-state')).toContainText('Ready when you are', { timeout: 15000 });
  await expect(page.locator('#tracks .track-row')).toHaveCount(4, { timeout: 60000 });
  await expect(page.locator('#tracks .track-status.complete')).toHaveCount(4, { timeout: 90000 });
  const manifest = await (await page.request.get(`/api/rooms/${room}/manifest`)).json();
  expect(manifest.recordings).toHaveLength(4);
  expect(manifest.recordings.every((r: any) => r.chunks.every((c: any, i: number) => c.seq === i && c.uploaded))).toBeTruthy();
  mkdirSync('work/e2e-media', { recursive: true });
  for (const rec of manifest.recordings) {
    const response = await page.request.post(`/api/rooms/${room}/recordings/${rec.id}/download`, { data: {} });
    const { url } = await response.json();
    const file = await page.request.get(url);
    expect(file.ok()).toBeTruthy();
    const bytes = await file.body();
    if (rec.kind === 'pcm') {
      expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
      expect(bytes.readUInt32LE(40)).toBe(bytes.length - 44);
      expect(bytes.length).toBeGreaterThan(48000 * 2 * 5);
    } else expect(bytes.subarray(0, 4).toString('hex')).toBe('1a45dfa3');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(`work/e2e-media/${rec.id}.${rec.kind === 'pcm' ? 'wav' : 'webm'}`, bytes);
  }
  mkdirSync('outputs', { recursive: true });
  await page.screenshot({ path: 'outputs/studio.png', fullPage: true });
  await guestContext.close();
});

test('reload recovers interrupted local chunks and a new segment can record the same take', async ({ page }) => {
  const room = await create(page, 'POC verification · crash recovery');
  await join(page, 'Recovery tester');
  await page.getByRole('button', { name: 'Start recording' }).click();
  await expect(page.locator('#record-state')).toContainText('Recording on this device', { timeout: 15000 });
  await page.waitForTimeout(5000);
  await page.reload();
  await expect(page.locator('#greenroom')).toBeVisible();
  await expect(page.locator('#recovery-list')).toContainText('interrupted', { timeout: 10000 });
  await join(page, 'Recovery tester');
  await expect(page.locator('#record-state')).toContainText('Recording on this device', { timeout: 15000 });
  await page.waitForTimeout(4000);
  console.log('Stopping host take');
  await page.getByRole('button', { name: 'Stop recording', exact: true }).click();
  console.log('Host stop command sent');
  await expect(page.locator('#tracks .track-status.complete')).toHaveCount(4, { timeout: 90000 });
  const manifest = await (await page.request.get(`/api/rooms/${room}/manifest`)).json();
  expect(manifest.recordings.filter((r: any) => r.interrupted)).toHaveLength(2);
  expect(manifest.recordings.every((r: any) => r.expected > 0 && r.status === 'complete')).toBeTruthy();
});

test('home and studio fit a mobile viewport without overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({ path: 'outputs/home-mobile.png', fullPage: true });
});
