import { storage, putObject, readObject, deleteObject, verifyObject, signPut } from '../src/server/storage';
const { prefix } = await storage();
const key = `${prefix}_checks/${crypto.randomUUID()}.txt`;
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
  console.log('PASS: presigned PUT, HEAD metadata/size verification, and exact GET round-trip.');
} catch (error) {
  console.error(error instanceof Error ? error.message.split('\n')[0].slice(0, 200) : 'Storage check failed');
  process.exitCode = 1;
} finally {
  if (uploaded) {
    try { await deleteObject(key); console.log('Test object removed.'); }
    catch { console.log('Test object could not be removed; delete the object under doubletake/_checks/ when convenient.'); }
  }
}
