import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand, ListObjectsV2Command, CopyObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { runtime } from './runtime';

type FileConfig = { application_key?: string; key_id?: string; bucket?: string; endpoint?: string; region?: string; accessKeyId?: string; secretAccessKey?: string };
let cached: Promise<{ client: S3Client; bucket: string; prefix: string }> | undefined;
export function storage(): Promise<{ client: S3Client; bucket: string; prefix: string }> {
  const current = runtime();
  if (current) return current.s3 ??= load();
  return cached ??= load().catch(error => { cached = undefined; throw error; });
}
async function load() {
  const variables = runtime()?.variables || process.env;
  const file = runtime() ? null : Bun.file(variables.BUCKET_CONFIG || 'bucket.json');
  const cfg: FileConfig = file && await file.exists() ? JSON.parse(await file.text()) : {};
  const accessKeyId = variables.S3_ACCESS_KEY_ID || cfg.accessKeyId || cfg.key_id;
  const secretAccessKey = variables.S3_SECRET_ACCESS_KEY || cfg.secretAccessKey || cfg.application_key;
  let bucket = variables.S3_BUCKET || cfg.bucket;
  let endpoint = variables.S3_ENDPOINT || cfg.endpoint;
  let region = variables.S3_REGION || cfg.region;
  let prefix = variables.S3_PREFIX || 'doubletake/';
  if (!accessKeyId || !secretAccessKey || !bucket) throw new Error('Storage is not configured. Add bucket.json or S3 environment variables.');
  if (!endpoint && cfg.application_key) {
    const response = await fetch('https://api.backblazeb2.com/b2api/v4/b2_authorize_account', {
      headers: { Authorization: `Basic ${Buffer.from(`${accessKeyId}:${secretAccessKey}`).toString('base64')}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`B2 authorization failed (${response.status}). Check bucket credentials.`);
    const auth = await response.json() as any;
    const api = auth.apiInfo.storageApi;
    endpoint = api.s3ApiUrl;
    const allowed = api.allowed;
    const matching = allowed.buckets?.find((b: any) => b.id === bucket || b.name === bucket);
    if (matching?.name) bucket = matching.name;
    else if (/^[a-f0-9]{24}$/.test(bucket!)) {
      const listing = await fetch(`${api.apiUrl}/b2api/v4/b2_list_buckets`, {
        method: 'POST', headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: auth.accountId, bucketId: bucket }), signal: AbortSignal.timeout(15000),
      });
      if (!listing.ok) throw new Error('Bucket ID could not be resolved. Use the bucket name in bucket.json.');
      bucket = ((await listing.json()) as any).buckets[0]?.bucketName;
    }
    if (allowed.namePrefix && !prefix.startsWith(allowed.namePrefix)) prefix = `${allowed.namePrefix.replace(/\/$/, '')}/doubletake/`;
  }
  if (!endpoint || !bucket) throw new Error('Set S3_ENDPOINT and S3_BUCKET.');
  region ||= new URL(endpoint).hostname.match(/^s3\.([^.]+)\.backblazeb2\.com$/)?.[1] || 'auto';
  prefix = `${prefix.replace(/\/+$/, '')}/`;
  return { client: new S3Client({ endpoint, region, forcePathStyle: true, requestHandler: { requestTimeout: 30000, connectionTimeout: 10000 }, credentials: { accessKeyId, secretAccessKey }, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' }), bucket, prefix };
}
export async function objectKey(room: string, participant: string, take: number, recording: string, sequence: number, checksum: string, staging = false) {
  const root = staging ? `uploads/${room}/${participant}/${recording}` : `sessions/${room}/takes/${take}/participants/${participant}/segments/${recording}/chunks`;
  const prefix = runtime() ? `${(runtime()!.variables.S3_PREFIX || 'doubletake/').replace(/\/+$/, '')}/` : (await storage()).prefix;
  return `${prefix}${root}/${String(sequence).padStart(8, '0')}-${checksum}.chunk`;
}
export async function signPut(key: string, size: number, checksum: string) {
  const { client, bucket } = await storage();
  return getSignedUrl(client, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: 'application/octet-stream', ContentLength: size, Metadata: { sha256: checksum } }), { expiresIn: 900, signableHeaders: new Set(['content-type', 'x-amz-meta-sha256']), unhoistableHeaders: new Set(['x-amz-meta-sha256']) });
}
export async function verifyObject(key: string, size: number, checksum: string) {
  const native = runtime()?.bucket;
  if (native) {
    const head = await native.head(key);
    return head?.size === size && head.customMetadata?.sha256 === checksum;
  }
  const { client, bucket } = await storage();
  const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  return head.ContentLength === size && head.Metadata?.sha256 === checksum;
}
export async function readObject(key: string, range?: { start: number; end: number }) {
  const native = runtime()?.bucket;
  if (native) {
    const object = await native.get(key, range ? { range: { offset: range.start, length: range.end - range.start + 1 } } : undefined);
    if (!object?.body) throw new Error('Missing capture object');
    const reader = object.body.getReader();
    return new ReadableStream<Uint8Array>({
      async pull(controller) { const next = await reader.read(); if (next.done) controller.close(); else controller.enqueue(next.value!); },
      async cancel() { await reader.cancel(); },
    });
  }
  const { client, bucket } = await storage();
  const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) }));
  if (!object.Body) throw new Error('Empty storage response');
  return object.Body.transformToWebStream();
}
export async function putObject(key: string, body: Uint8Array, checksum?: string) {
  const native = runtime()?.bucket;
  if (native) {
    await native.put(key, body, { httpMetadata: { contentType: 'application/octet-stream' }, customMetadata: checksum ? { sha256: checksum } : {} });
    return;
  }
  const { client, bucket } = await storage();
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'application/octet-stream', ...(checksum ? { Metadata: { sha256: checksum } } : {}) }));
}
export async function deleteObject(key: string) {
  const native = runtime()?.bucket;
  if (native) return native.delete(key);
  const { client, bucket } = await storage();
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}
// Capture objects are never presigned for writing. Outstanding grants can only alter staging.
export async function publishObject(source: string, target: string, size: number, checksum: string) {
  const publish = runtime()?.publish;
  if (publish) return publish(source, target, size, checksum);
  const { client, bucket } = await storage();
  let head;
  try { head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: source })); }
  catch (error: any) { if (error.$metadata?.httpStatusCode === 404) return false; throw error; }
  if (head.ContentLength !== size || head.Metadata?.sha256 !== checksum) return false;
  const version = head.VersionId ? `?versionId=${encodeURIComponent(head.VersionId)}` : '';
  await client.send(new CopyObjectCommand({ Bucket: bucket, Key: target, CopySource: `${encodeURIComponent(bucket)}/${source.split('/').map(encodeURIComponent).join('/')}${version}`, ...(head.ETag ? { CopySourceIfMatch: head.ETag } : {}), MetadataDirective: 'COPY' }));
  return verifyObject(target, size, checksum);
}
export async function getJSON<T>(path: string): Promise<{ value: T; etag: string } | null> {
  const native = runtime()?.bucket;
  if (native) {
    const object = await native.get(stateKey(path));
    if (object && !object.json) throw new Error('State response has no body');
    return object ? { value: await object.json!<T>(), etag: object.etag } : null;
  }
  const { client, bucket, prefix } = await storage();
  try {
    const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: `${prefix}_state/v1/${path}.json` }));
    if (!object.ETag) throw new Error('State store did not return an ETag');
    return { value: JSON.parse(await object.Body!.transformToString()) as T, etag: object.ETag };
  } catch (error: any) {
    if (error.name === 'NoSuchKey') return null;
    throw error;
  }
}
export async function putJSON(path: string, value: unknown, etag: string | null) {
  const native = runtime()?.bucket;
  if (native) {
    const object = await native.put(stateKey(path), JSON.stringify(value), { httpMetadata: { contentType: 'application/json' }, onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: '*' } });
    if (!object) throw new Error('StateConflict');
    return object.etag;
  }
  const { client, bucket, prefix } = await storage();
  const result = await client.send(new PutObjectCommand({ Bucket: bucket, Key: `${prefix}_state/v1/${path}.json`, Body: JSON.stringify(value), ContentType: 'application/json', ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' }) }));
  if (!result.ETag) throw new Error('State store did not return an ETag');
  return result.ETag;
}
export async function removeJSON(path: string) {
  const native = runtime()?.bucket;
  if (native) return native.delete(stateKey(path));
  const { prefix } = await storage();
  await deleteObject(`${prefix}_state/v1/${path}.json`);
}
export async function listJSON(path: string) {
  const native = runtime()?.bucket;
  if (native) {
    const root = stateKey('').slice(0, -5), keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await native.list({ prefix: root + path, cursor });
      for (const item of page.objects) if (item.key.endsWith('.json')) keys.push(item.key.slice(root.length, -5));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return keys;
  }
  const { client, bucket, prefix } = await storage();
  const root = `${prefix}_state/v1/`, keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: root + path, ContinuationToken: token }));
    for (const item of page.Contents || []) if (item.Key?.endsWith('.json')) keys.push(item.Key.slice(root.length, -5));
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
    if (page.IsTruncated && !token) throw new Error('Storage returned an incomplete listing');
  } while (token);
  return keys;
}
function stateKey(path: string) { return `${(runtime()?.variables.S3_PREFIX || 'doubletake/').replace(/\/+$/, '')}/_state/v1/${path}.json`; }
