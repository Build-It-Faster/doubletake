import { AsyncLocalStorage } from 'node:async_hooks';
import type { BucketState, Presence } from './state';
import type { config } from './config';
// Narrow storage port shared by generated Workerd types and the local Bun build.
export type BucketBinding = {
  get(key: string, options?: { range: { offset: number; length: number } }): Promise<{
    etag: string;
    json?<T>(): Promise<T>;
    body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } };
  } | null>;
  head(key: string): Promise<{ size: number; customMetadata?: Record<string, string> } | null>;
  put(key: string, value: string | Uint8Array, options?: { httpMetadata?: { contentType: string }; customMetadata?: Record<string, string>; onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }): Promise<{ etag: string } | null>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
};

type Runtime = {
  config: typeof config;
  state: BucketState;
  presence: Map<string, Presence>;
  locks: Map<string, Promise<unknown>>;
  bucket: BucketBinding;
  variables: Record<string, string | undefined>;
  s3?: Promise<{ client: import('@aws-sdk/client-s3').S3Client; bucket: string; prefix: string }>;
  publish?: (source: string, target: string, size: number, checksum: string) => Promise<boolean>;
};
const context = new AsyncLocalStorage<Runtime>();
export const runtime = () => context.getStore();
export const withRuntime = <T>(value: Runtime, action: () => T) => context.run(value, action);
