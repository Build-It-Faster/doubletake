import { BucketWorkspace } from './workspace';

// Never serialize a workspace: it owns provider credentials and derived signing keys.
let current: BucketWorkspace | undefined;
export const bucketSession = () => current;
export const setBucketSession = (workspace?: BucketWorkspace) => { current = workspace; };
export function restoreBucketInvite(fragment: string) {
  const value = new URLSearchParams(fragment.replace(/^#/, '')).get('bucket');
  if (!value) return false;
  if (value.length > 24000) throw new Error('Invalid bucket invitation.');
  setBucketSession(BucketWorkspace.invited(JSON.parse(atob(value))));
  return true;
}
