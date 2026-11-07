import type { Identity } from './local';
import { bucketSession } from './bucket/session';

export async function api<T = any>(path: string, options: { method?: string; body?: unknown; identity?: Identity } = {}): Promise<T> {
  const workspace = bucketSession();
  if (!workspace) throw new Error(options.identity?.workspace ? 'Reconnect the recording’s bucket to resume its uploads.' : 'Connect your bucket to continue. Local recordings remain on this device.');
  if (options.identity && options.identity.workspace !== workspace.id) throw new Error('Reconnect the recording’s bucket to resume its uploads. Legacy hosted recordings can still be saved locally.');
  return workspace.request(path, options);
}
export const roomPath = (identity: Identity) => `/rooms/${identity.room}`;
export async function clockOffset() {
  // Bucket-only sessions use device epoch. No application time service is contacted.
  return 0;
}
