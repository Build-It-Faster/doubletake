import { z } from 'zod';

const credentials = z.object({ accessKeyId: z.string().min(1).max(256), secretAccessKey: z.string().min(1).max(512), sessionToken: z.string().max(8192).optional() });
export const connectionInput = z.object({
  accountId: z.string().regex(/^[a-f0-9]{32}$/), bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
  prefix: z.string().max(200).regex(/^[a-zA-Z0-9_/-]*$/).refine(s => !s.includes('//')).default('doubletake/'),
  ...credentials.shape,
});
export type BucketConnection = z.infer<typeof connectionInput>;
export type BucketCredentials = z.infer<typeof credentials>;
export const inviteInput = z.object({ version: z.literal(1), accountId: connectionInput.shape.accountId, bucket: connectionInput.shape.bucket,
  prefix: connectionInput.shape.prefix, room: z.uuid(), participant: z.uuid(), expires: z.number(), read: credentials, write: credentials });
export type BucketInvite = z.infer<typeof inviteInput>;
