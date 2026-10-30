import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

type FileConfig = { application_key?: string; key_id?: string; bucket?: string; endpoint?: string; region?: string; accessKeyId?: string; secretAccessKey?: string };
let cached: Promise<{ client: S3Client; bucket: string; prefix: string }> | undefined;
export function storage() {
  return cached ??= load().catch(error => { cached = undefined; throw error; });
}
async function load() {
  const file = Bun.file(process.env.BUCKET_CONFIG || 'bucket.json');
  const cfg: FileConfig = await file.exists() ? await file.json() : {};
  const accessKeyId = process.env.S3_ACCESS_KEY_ID || cfg.accessKeyId || cfg.key_id;
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY || cfg.secretAccessKey || cfg.application_key;
  let bucket = process.env.S3_BUCKET || cfg.bucket;
  let endpoint = process.env.S3_ENDPOINT || cfg.endpoint;
  let region = process.env.S3_REGION || cfg.region;
  let prefix = process.env.S3_PREFIX || 'doubletake/';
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
  return { client: new S3Client({ endpoint, region, forcePathStyle: true, requestHandler: { requestTimeout: 30000, connectionTimeout: 10000 }, credentials: { accessKeyId, secretAccessKey }, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' }), bucket, prefix };
}
export async function objectKey(room: string, recording: string, sequence: number) {
  return `${(await storage()).prefix}${room}/${recording}/${String(sequence).padStart(8, '0')}.chunk`;
}
export async function signPut(key: string, size: number, checksum: string) {
  const { client, bucket } = await storage();
  return getSignedUrl(client, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: 'application/octet-stream', ContentLength: size, Metadata: { sha256: checksum } }), { expiresIn: 900, signableHeaders: new Set(['content-type', 'x-amz-meta-sha256']), unhoistableHeaders: new Set(['x-amz-meta-sha256']) });
}
export async function verifyObject(key: string, size: number, checksum: string) {
  const { client, bucket } = await storage();
  const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
  return head.ContentLength === size && head.Metadata?.sha256 === checksum;
}
export async function readObject(key: string, range?: { start: number; end: number }) {
  const { client, bucket } = await storage();
  const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) }));
  if (!object.Body) throw new Error('Empty storage response');
  return object.Body.transformToWebStream();
}
export async function putObject(key: string, body: Uint8Array, checksum?: string) {
  const { client, bucket } = await storage();
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: 'application/octet-stream', ...(checksum ? { Metadata: { sha256: checksum } } : {}) }));
}
export async function deleteObject(key: string) {
  const { client, bucket } = await storage();
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}
