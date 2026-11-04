import { Hono } from 'hono';
import { z } from 'zod';
import { hostIdentity } from './host-auth';
import { config, hash } from './config';
import { state } from './state';
import { connectionInput } from '../shared/bucket-connection';

// A separate encryption key survives Clerk runtime-key rotation. AAD binds each envelope to its owner and ID.
async function vaultKey() {
  if (!config.credentialVaultKey) throw new Error('Credential vault is not configured.');
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(config.credentialVaultKey));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function sealConnection(value: unknown, owner: string, id: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`${owner}:${id}`) }, await vaultKey(), new TextEncoder().encode(JSON.stringify(value)));
  return { version: 1 as const, iv: Array.from(iv), ciphertext: Array.from(new Uint8Array(ciphertext)) };
}
export async function openConnection(value: Awaited<ReturnType<typeof sealConnection>>, owner: string, id: string) {
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(value.iv), additionalData: new TextEncoder().encode(`${owner}:${id}`) }, await vaultKey(), new Uint8Array(value.ciphertext));
  return connectionInput.parse(JSON.parse(new TextDecoder().decode(plaintext)));
}
type SavedConnection = { id: string; name: string; accountId: string; bucket: string; prefix: string; envelope: Awaited<ReturnType<typeof sealConnection>> };
export const connections = new Hono();
connections.use('*', async (c, next) => {
  if (config.authProvider !== 'clerk' || !await hostIdentity(c)) return c.json({ error: 'Sign in with Clerk to manage saved bucket connections.' }, 401);
  c.header('Cache-Control', 'no-store'); await next();
});
async function root(c: Parameters<typeof hostIdentity>[0]) { return `connections/${hash((await hostIdentity(c))!.id)}/`; }
connections.get('/', async c => {
  const rows = await state.list<SavedConnection>(await root(c));
  return c.json(rows.map(({ envelope, ...summary }) => summary));
});
connections.post('/', async c => {
  if (!config.credentialVaultKey) return c.json({ error: 'Saved bucket connections are not configured.' }, 503);
  const input = z.object({ name: z.string().trim().min(1).max(80), connection: connectionInput }).parse(await c.req.json());
  const user = (await hostIdentity(c))!, id = crypto.randomUUID();
  const { accountId, bucket, prefix } = input.connection;
  await state.put<SavedConnection>(`${await root(c)}${id}`, { id, name: input.name, accountId, bucket, prefix, envelope: await sealConnection(input.connection, user.id, id) });
  return c.json({ id, name: input.name }, 201);
});
connections.post('/:id/load', async c => {
  const id = z.uuid().parse(c.req.param('id')), saved = await state.get<SavedConnection>(`${await root(c)}${id}`);
  if (!saved) return c.json({ error: 'Connection not found.' }, 404);
  const ownerId = (await hostIdentity(c))!.id;
  return c.json({ connection: await openConnection(saved.envelope, ownerId, id), ownerId });
});
connections.delete('/:id', async c => {
  const id = z.uuid().parse(c.req.param('id'));
  await state.remove(`${await root(c)}${id}`); return c.json({ ok: true });
});
