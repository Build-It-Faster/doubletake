import { test, expect } from 'bun:test';

test('real S3 adapter sends conditional writes, paginates and publishes outside upload grants', async () => {
  type Object = { bytes: Uint8Array; etag: string; checksum: string | null; type: string | null };
  const objects = new Map<string, Object>();
  let revision = 0, copies = 0, lists = 0;
  const xml = (body: string, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'application/xml' } });
  const error = (code: string, status: number) => xml(`<Error><Code>${code}</Code><Message>Test storage error</Message></Error>`, status);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const url = new URL(req.url), key = decodeURIComponent(url.pathname).replace(/^\/bucket\//, '');
    if (url.searchParams.get('list-type') === '2') {
      lists++;
      const keys = [...objects.keys()].filter(k => k.startsWith(url.searchParams.get('prefix') || '')).sort();
      const start = Number(url.searchParams.get('continuation-token') || 0), page = keys.slice(start, start + 2), more = start + 2 < keys.length;
      return xml(`<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + 2}</NextContinuationToken>` : ''}${page.map(k => `<Contents><Key>${k}</Key><Size>${objects.get(k)!.bytes.length}</Size></Contents>`).join('')}</ListBucketResult>`);
    }
    if (req.method === 'PUT') {
      const old = objects.get(key), match = req.headers.get('if-match');
      if ((req.headers.get('if-none-match') === '*' && old) || (match && old?.etag !== match)) return error('PreconditionFailed', 412);
      const source = req.headers.get('x-amz-copy-source');
      let object: Object;
      if (source) {
        const original = objects.get(decodeURIComponent(source).replace(/^bucket\//, '').split('?')[0]);
        if (!original) return error('NoSuchKey', 404);
        if (req.headers.get('x-amz-copy-source-if-match') !== original.etag) return error('PreconditionFailed', 412);
        object = { ...original, bytes: original.bytes.slice(), etag: `"${++revision}"` }; copies++;
      } else object = { bytes: new Uint8Array(await req.arrayBuffer()), etag: `"${++revision}"`, checksum: req.headers.get('x-amz-meta-sha256'), type: req.headers.get('content-type') };
      objects.set(key, object);
      return source ? xml(`<CopyObjectResult><ETag>&quot;${revision}&quot;</ETag><LastModified>2026-01-01T00:00:00Z</LastModified></CopyObjectResult>`) : new Response(null, { headers: { ETag: object.etag } });
    }
    if (req.method === 'DELETE') { objects.delete(key); return new Response(null, { status: 204 }); }
    const object = objects.get(key);
    if (!object) return req.method === 'HEAD' ? new Response(null, { status: 404 }) : error('NoSuchKey', 404);
    return new Response(req.method === 'HEAD' ? null : Buffer.from(object.bytes), { headers: { ETag: object.etag, 'Content-Length': String(object.bytes.length), ...(object.checksum ? { 'x-amz-meta-sha256': object.checksum } : {}), ...(object.type ? { 'Content-Type': object.type } : {}) } });
  } });
  try {
    // Separate process: API tests mock storage, this test exercises the actual SDK/HTTP boundary.
    const child = Bun.spawn([process.execPath, 'tests/fixtures/storage-contract.ts'], { env: { ...process.env, S3_ENDPOINT: server.url.origin, S3_BUCKET: 'bucket', S3_REGION: 'auto', S3_ACCESS_KEY_ID: 'test-key', S3_SECRET_ACCESS_KEY: 'test-secret', S3_PREFIX: 'isolated-prefix/', BUCKET_CONFIG: '/nonexistent/test-bucket.json' }, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
    expect(stdout).toContain('Storage protocol passed'); expect(lists).toBeGreaterThanOrEqual(3); expect(copies).toBe(2);
  } finally { server.stop(true); }
});
