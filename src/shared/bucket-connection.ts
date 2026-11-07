import { z } from 'zod';

const credentials = z.object({ accessKeyId: z.string().min(1).max(256), secretAccessKey: z.string().min(1).max(512), sessionToken: z.string().max(8192).optional() });
export const iceServersInput = z.array(z.object({ urls: z.union([z.string().regex(/^(stun|turn|turns):/), z.array(z.string().regex(/^(stun|turn|turns):/)).min(1).max(12)]), username: z.string().max(1024).optional(), credential: z.string().max(1024).optional() })).min(1).max(8);
export const connectionInput = z.object({
  accountId: z.string().regex(/^[a-f0-9]{32}$/), bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
  prefix: z.string().max(200).regex(/^[a-zA-Z0-9_/-]*$/).refine(s => !s.includes('//')).default('doubletake/'),
  ...credentials.shape,
  turnIssuer: z.object({ url: z.url().refine(value => { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash; }, 'Use an HTTPS issuer URL without credentials, query, or fragment.'), token: z.string().min(32).max(256) }).optional(),
});
export type BucketConnection = z.infer<typeof connectionInput>;
export type BucketCredentials = z.infer<typeof credentials>;
export const inviteInput = z.object({ version: z.literal(1), accountId: connectionInput.shape.accountId, bucket: connectionInput.shape.bucket,
  prefix: connectionInput.shape.prefix, room: z.uuid(), participant: z.uuid(), expires: z.number(), read: credentials, write: credentials });
export type BucketInvite = z.infer<typeof inviteInput>;
