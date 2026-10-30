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
  await page.getByRole('button', { name: 'Create session' }).click();
  await expect(page.getByRole('heading', { name: 'Ready to join?' })).toBeVisible();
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
  await page.getByRole('tab', { name: /^Takes/ }).click();
  await expect(page.locator('#device-status-label')).toContainText('Recording locally');
  await expect(page.locator('#studio-screen')).not.toBeVisible();
  await page.getByRole('tab', { name: 'Studio', exact: true }).click();
  await expect(page.locator('#record-state')).toContainText('Recording on this device');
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
  await page.getByRole('tab', { name: /^Takes/ }).click();
  await expect(page.locator('#tracks .take-group')).toHaveCount(1);
  await expect(page.locator('#tracks .take-person')).toHaveCount(2);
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
  await expect(page.locator('#upload-percent')).toHaveText('100% uploaded');
  const hostParticipant = manifest.participants.find((p: any) => p.name === 'Host');
  const localVideo = manifest.recordings.find((r: any) => r.kind === 'av' && r.participant === hostParticipant.id);
  await page.context().setOffline(true);
  await page.locator(`[data-play="${localVideo.id}"]`).click();
  await expect(page.locator('#playback-status')).toContainText('Playing from this device');
  await page.locator('#playback-video').evaluate(async (element: HTMLVideoElement) => { await element.play(); });
  await expect.poll(() => page.locator('#playback-video').evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Close recording preview' }).click();
  await expect(page.locator('#recording-playback')).not.toBeVisible();
  await page.context().setOffline(false);
  await page.locator(`[data-asset-options="${localVideo.id}"] > summary`).click();
  await page.locator(`[data-bucket-preview="${localVideo.id}"]`).click();
  await expect(page.locator('#playback-status')).toContainText('Uploaded original', { timeout: 30000 });
  await page.locator('#playback-video').evaluate(async (element: HTMLVideoElement) => { await element.play(); });
  await expect.poll(() => page.locator('#playback-video').evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Close recording preview' }).click();
  mkdirSync('outputs', { recursive: true });
  await page.locator(`[data-asset-options="${localVideo.id}"] > summary`).click();
  await page.screenshot({ path: 'outputs/takes.png', fullPage: true });
  await page.getByRole('tab', { name: 'Studio', exact: true }).click();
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
  await page.getByRole('tab', { name: /^Takes/ }).click();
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

test('audio-only preview, paused uploads, offline reload and a closed studio preserve originals', async ({ page }) => {
  await page.addInitScript(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    (window as any).__captureRequests = 0;
    navigator.mediaDevices.getUserMedia = async constraints => { (window as any).__captureRequests++; return capture(constraints); };
  });
  const room = await create(page, 'Capture verification · offline audio');
  // Solo mode isolates capture from the conferencing service in this scenario.
  await page.route(`**/api/rooms/${room}/call`, route => route.fulfill({ json: { provider: 'none' } }));
  await page.getByLabel('Camera', { exact: true }).selectOption('none');
  await page.getByRole('button', { name: 'Check camera & microphone' }).click();
  await expect(page.locator('#preview-label')).toHaveText('Audio only');
  await expect(page.locator('#storage-detail')).toContainText('available');
  await expect(page.locator('[data-mic-current]').first()).not.toHaveText('—');
  await page.screenshot({ path: 'outputs/greenroom.png', fullPage: true });
  await page.getByLabel('Your name').fill('Audio host');
  await page.getByRole('button', { name: 'Enter studio' }).click();
  await expect(page.locator('#call-state')).toHaveText('SOLO MODE');
  expect(await page.evaluate(() => (window as any).__captureRequests)).toBe(1);
  await expect(page.locator('#people')).toContainText('Ready');
  await page.getByRole('button', { name: 'Start recording', exact: true }).click();
  await expect(page.locator('#record-state')).toContainText('Recording on this device');
  await expect(page.locator('#recovery-list .recovery-row')).toHaveCount(2);
  await page.locator('#device-status > summary').click();
  await page.getByRole('button', { name: 'Pause uploads', exact: true }).click();
  await expect(page.locator('#upload-transport')).toHaveText('Paused');
  await page.locator('#device-status > summary').click();
  await page.waitForTimeout(4000);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.context().setOffline(true);
  await page.getByRole('button', { name: 'Stop my recording', exact: true }).click();
  await expect(page.locator('#record-state')).toContainText('Local recorder stopped');
  await expect.poll(async () => Number.parseInt((await page.locator('#upload-percent').textContent())!)).toBeLessThan(100);
  await expect(page.locator('#upload-detail')).toContainText('buffered');
  await page.locator('#device-status > summary').click();
  await page.locator('#recovery-list [data-local-preview]').last().click();
  await expect(page.locator('#playback-status')).toContainText('Playing from this device');
  await page.locator('#playback-audio').evaluate(async (element: HTMLAudioElement) => { await element.play(); });
  await expect.poll(() => page.locator('#playback-audio').evaluate((element: HTMLAudioElement) => element.currentTime)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Close recording preview' }).click();
  await page.reload();
  await expect(page.locator('#greenroom')).toBeVisible();
  await expect(page.locator('#recovery-list .recovery-row')).toHaveCount(2);
  await page.locator('#device-status > summary').click();
  await expect(page.getByRole('button', { name: 'Resume uploads', exact: true })).toBeVisible();
  // Close the room while bytes are offline: admission closes but recovery upload remains authorized.
  await page.context().setOffline(false);
  expect((await page.request.post(`/api/rooms/${room}/control`, { data: { action: 'stop' } })).ok()).toBeTruthy();
  expect((await page.request.post(`/api/rooms/${room}/closed`, { data: { closed: true } })).ok()).toBeTruthy();
  await page.getByRole('button', { name: 'Resume uploads', exact: true }).click();
  await expect(page.locator('#recovery-list')).not.toContainText('upload pending', { timeout: 60000 });
  const manifest = await (await page.request.get(`/api/rooms/${room}/manifest`)).json();
  expect(manifest.version).toBe(2); expect(manifest.room.closed).toBe(true);
  expect(manifest.recordings).toHaveLength(2);
  expect(manifest.recordings.every((r: any) => r.status === 'complete' && r.mime.startsWith('audio/'))).toBeTruthy();
  const pcm = manifest.recordings.find((r: any) => r.kind === 'pcm');
  expect(pcm.audio.samples).toBeGreaterThan(48000 * 3);
  // Exercise the streaming local-save path without a native OS file dialog.
  await page.evaluate(() => {
    const parts: BlobPart[] = [];
    Object.defineProperty(window, 'showSaveFilePicker', { configurable: true, value: async () => ({ createWritable: async () => ({ write: async (part: BlobPart) => { parts.push(part); }, close: async () => {
      const bytes = await new Blob(parts).arrayBuffer();
      (window as any).__localSave = { size: bytes.byteLength, riff: new TextDecoder().decode(bytes.slice(0, 4)), payload: new DataView(bytes).getUint32(40, true) };
    }, abort: async () => {} }) }) });
  });
  await page.locator(`#recovery-list [data-local="${pcm.id}"]`).click();
  await expect.poll(() => page.evaluate(() => (window as any).__localSave)).toEqual({ size: pcm.audio.samples * 2 + 44, riff: 'RIFF', payload: pcm.audio.samples * 2 });
  await page.context().setOffline(true);
  await page.goto(`/studio/${room}/takes`);
  await expect(page.locator('#takes-screen')).toBeVisible();
  await expect(page.locator('#tracks .take-group')).toHaveCount(1);
  await expect(page.locator('#tracks .take-person')).toHaveCount(1);
  await page.locator(`[data-play="${pcm.id}"]`).click();
  await expect(page.locator('#playback-status')).toContainText('Playing from this device');
  await page.getByRole('button', { name: 'Close recording preview' }).click();
  expect(await page.evaluate(() => (window as any).__captureRequests)).toBe(0);
  await page.context().setOffline(false);
});

test('embedded mic gain measures headroom and ceiling hits on the selected stream', async ({ page }) => {
  // A deterministic browser-generated tone exercises the full worklet/UI path.
  await page.addInitScript(() => {
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      const stream = await capture(constraints);
      const context = new AudioContext({ sampleRate: 48000 });
      const oscillator = context.createOscillator(), gain = context.createGain(), destination = context.createMediaStreamDestination();
      oscillator.frequency.value = 440; gain.gain.value = 0.35;
      oscillator.connect(gain).connect(destination); oscillator.start(); await context.resume();
      stream.getAudioTracks().forEach(track => { stream.removeTrack(track); track.stop(); });
      stream.addTrack(destination.stream.getAudioTracks()[0]);
      (window as any).__testGain = gain;
      return stream;
    };
  });
  await create(page, 'Signal verification · mic gain');
  await page.getByLabel('Camera', { exact: true }).selectOption('none');
  await page.getByRole('button', { name: 'Check camera & microphone' }).click();
  await expect(page.locator('[data-mic-advice]').first()).toHaveText('In the target range');
  await expect.poll(() => page.locator('[data-mic-current]').first().textContent()).toMatch(/^−9\.\d$/);
  await page.screenshot({ path: 'outputs/mic-gain.png', fullPage: true });
  await page.evaluate(() => { (window as any).__testGain.gain.value = 1.05; });
  await expect(page.locator('[data-mic-advice]').first()).toHaveText('Digital ceiling reached');
  await expect.poll(async () => Number(await page.locator('[data-mic-hits]').first().textContent())).toBeGreaterThan(0);
  await page.evaluate(() => { (window as any).__testGain.gain.value = 0.05; });
  await page.waitForTimeout(150);
  await page.locator('[data-mic-reset]').first().click();
  await expect(page.locator('[data-mic-advice]').first()).toHaveText('Peak is below target');
  await expect(page.locator('[data-mic-hits]').first()).toHaveText('0');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});


test('Takes opens directly without joining the call or requesting devices', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__captureRequests = 0;
    const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => { (window as any).__captureRequests++; return capture(constraints); };
  });
  const room = await create(page, 'Review verification · no devices');
  await page.goto(`/studio/${room}/takes`);
  await expect(page.getByRole('tab', { name: /^Takes/ })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#takes-screen')).toBeVisible();
  await expect(page.locator('#studio-screen')).not.toBeVisible();
  await expect(page.locator('#tracks')).toContainText('No takes yet');
  expect(await page.evaluate(() => (window as any).__captureRequests)).toBe(0);
  await expect(page.locator('#device-status-label')).toHaveText('This device is ready');
  await page.getByRole('tab', { name: 'Studio', exact: true }).click();
  await expect(page.locator('#greenroom')).toBeVisible();
  await page.goBack();
  await expect(page.locator('#takes-screen')).toBeVisible();
  await page.getByRole('tab', { name: /^Takes/ }).focus();
  await page.keyboard.press('Home');
  await expect(page.locator('#studio-screen')).toBeVisible();
  await page.keyboard.press('End');
  await expect(page.locator('#takes-screen')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__captureRequests)).toBe(0);
});
