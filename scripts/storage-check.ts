import { storage, readObject, deleteObject, verifyObject, signPut, publishObject, putJSON, getJSON, removeJSON } from '../src/server/storage';
const { prefix } = await storage();
const id = crypto.randomUUID(), key = `${prefix}_checks/${id}.txt`, publishedKey = `${key}.accepted`, statePath = `_checks/${id}`;
const data = new TextEncoder().encode('Doubletake storage round-trip test');
const checksum = new Bun.CryptoHasher('sha256').update(data).digest('hex');
let uploaded = false;
try {
  const url = await signPut(key, data.length, checksum);
  const response = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'x-amz-meta-sha256': checksum }, body: data });
  if (!response.ok) {
    const text = await response.text();
    const code = text.match(/<Code>([^<]+)<\/Code>/)?.[1] || 'Unknown';
    const message = text.match(/<Message>([^<]+)<\/Message>/)?.[1] || '';
    throw new Error(`Signed upload failed (${response.status}, ${code}): ${message}`);
  }
  uploaded = true;
  if (!await verifyObject(key, data.length, checksum)) throw new Error('HEAD verification failed');
  const received = new Uint8Array(await new Response(await readObject(key)).arrayBuffer());
  if (!Buffer.from(data).equals(Buffer.from(received))) throw new Error('Downloaded bytes differ');
  if (!await publishObject(key, publishedKey, data.length, checksum)) throw new Error('Server-side publication failed');
  const etag = await putJSON(statePath, { version: 1 }, null);
  async function expectConflict(action: () => Promise<unknown>) {
    try { await action(); } catch (error: any) {
      if (error.$metadata?.httpStatusCode === 412 || error.$metadata?.httpStatusCode === 409) return;
      throw error;
    }
    throw new Error('Bucket ignored a conditional write. Use R2 or another store with enforced conditional PUTs.');
  }
  await expectConflict(() => putJSON(statePath, { version: 2 }, null));
  await putJSON(statePath, { version: 3 }, etag);
  await expectConflict(() => putJSON(statePath, { version: 4 }, etag));
  if ((await getJSON<{ version: number }>(statePath))?.value.version !== 3) throw new Error('Conditional state round-trip failed');
  console.log('PASS: presigned PUT, HEAD/GET, server-side copy, and enforced conditional metadata writes.');
} catch (error) {
  console.error(error instanceof Error ? error.message.split('\n')[0].slice(0, 200) : 'Storage check failed');
  process.exitCode = 1;
} finally {
  if (uploaded) {
    try { await deleteObject(key); await deleteObject(publishedKey); await removeJSON(statePath); console.log('Test objects removed.'); }
    catch { console.log('Test objects could not all be removed; check _checks/ and _state/v1/_checks/ under the configured prefix.'); }
  }
}
