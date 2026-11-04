import { AwsClient } from 'aws4fetch';
import { SignJWT } from 'jose';

export { connectionInput, inviteInput } from '../../shared/bucket-connection';
export type { BucketConnection, BucketCredentials, BucketInvite } from '../../shared/bucket-connection';
import type { BucketConnection, BucketCredentials } from '../../shared/bucket-connection';
export const digest = async (value: BufferSource) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', value))].map(b => b.toString(16).padStart(2, '0')).join('');
export const workspaceId = (c: Pick<BucketConnection, 'accountId' | 'bucket' | 'prefix'>) => `r2:${c.accountId}:${c.bucket}:${c.prefix}`;

// This object and its signing-key cache live only in the current page's memory.
export class BucketObjects {
  readonly endpoint: string;
  private signer: AwsClient;
  constructor(readonly connection: Pick<BucketConnection, 'accountId' | 'bucket' | 'prefix'>, keys: BucketCredentials) {
    this.endpoint = `https://${connection.accountId}.r2.cloudflarestorage.com`;
    this.signer = new AwsClient({ ...keys, region: 'auto', service: 's3', retries: 0 });
  }
  url(key = '') { return `${this.endpoint}/${this.connection.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`; }
  async request(key: string, init: RequestInit = {}) {
    try { return await this.signer.fetch(this.url(key), { ...init, signal: AbortSignal.timeout(30000), cache: 'no-store' }); }
    catch { throw new Error('Cannot reach R2. Check the connection and bucket CORS configuration.'); }
  }
  async get<T>(key: string): Promise<{ value: T; etag: string } | null> {
    const response = await this.request(key);
    if (response.status === 404) return null;
    this.check(response);
    const etag = response.headers.get('ETag');
    if (!etag) throw new Error('Expose ETag in the bucket CORS configuration.');
    // Cloudflare can mark the HTTP ETag weak after transfer compression; S3 conditions
    // need the original quoted object ETag, not the W/ transfer validator prefix.
    return { value: await response.json() as T, etag: etag.replace(/^W\//, '') };
  }
  async put(key: string, value: unknown, etag: string | null) {
    const response = await this.request(key, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }) }, body: JSON.stringify(value) });
    if (response.status === 412 || response.status === 409) throw new Error('Studio changed on another device. Refresh and retry.');
    this.check(response);
  }
  async list(prefix: string) {
    const keys: string[] = [];
    let cursor = '';
    do {
      const url = new URL(this.url());
      url.searchParams.set('list-type', '2'); url.searchParams.set('prefix', prefix);
      if (cursor) url.searchParams.set('continuation-token', cursor);
      let response: Response;
      try { response = await this.signer.fetch(url, { signal: AbortSignal.timeout(30000), cache: 'no-store' }); }
      catch { throw new Error('Cannot list R2. Check credentials and bucket CORS configuration.'); }
      this.check(response);
      const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
      if (xml.querySelector('parsererror')) throw new Error('Invalid bucket listing.');
      keys.push(...Array.from(xml.querySelectorAll('Contents > Key'), el => el.textContent!));
      cursor = xml.querySelector('IsTruncated')?.textContent === 'true' ? xml.querySelector('NextContinuationToken')?.textContent || '' : '';
      if (xml.querySelector('IsTruncated')?.textContent === 'true' && !cursor) throw new Error('Incomplete bucket listing.');
    } while (cursor);
    return keys;
  }
  async signedPut(key: string, checksum: string) {
    const url = new URL(this.url(key)); url.searchParams.set('X-Amz-Expires', '900');
    const headers = { 'Content-Type': 'application/octet-stream', 'x-amz-meta-sha256': checksum, 'If-None-Match': '*' };
    const signed = await this.signer.sign(url, { method: 'PUT', headers, aws: { signQuery: true, allHeaders: true } });
    return { url: signed.url, headers };
  }
  check(response: Response) {
    if (!response.ok) throw new Error(response.status === 403 || response.status === 401 ? 'R2 access denied. Reconnect with valid bucket credentials or a fresh invitation.' : `Bucket operation failed (${response.status}).`);
  }
}

export async function delegate(connection: BucketConnection, prefixes: string[], actions: string[], expires: number): Promise<BucketCredentials> {
  if (connection.sessionToken) throw new Error('Guest invitations need a parent R2 key. Reconnect with a bucket-scoped parent key.');
  const jwt = await new SignJWT({ bucket: connection.bucket, actions, paths: { prefixPaths: prefixes, objectPaths: [] } })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject(connection.accountId).setIssuer(connection.accessKeyId)
    .setAudience(`${connection.accountId}.r2.cloudflarestorage.com`).setIssuedAt().setExpirationTime(Math.floor(expires / 1000))
    .sign(new TextEncoder().encode(connection.secretAccessKey));
  return { accessKeyId: connection.accessKeyId, secretAccessKey: await digest(new TextEncoder().encode(jwt)), sessionToken: btoa(`jwt/${jwt}`) };
}
