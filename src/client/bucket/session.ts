import { BucketWorkspace } from './workspace';

// Never serialize a workspace: it owns provider credentials and derived signing keys.
let current: BucketWorkspace | undefined;
let owner: string | undefined;
export const bucketSession = () => current;
export const bucketSessionOwner = () => owner;
export const setBucketSession = (workspace?: BucketWorkspace, clerkOwner?: string) => { current = workspace; owner = clerkOwner; };
export function restoreBucketInvite(fragment: string) {
  const value = new URLSearchParams(fragment.replace(/^#/, '')).get('bucket');
  if (!value) return false;
  if (value.length > 24000) throw new Error('Invalid bucket invitation.');
  setBucketSession(BucketWorkspace.invited(JSON.parse(atob(value))));
  return true;
}
