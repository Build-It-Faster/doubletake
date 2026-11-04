import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, deleteCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { createGoogleAuth, googleConfigured, issueSession } from './auth';
import { hostIdentity, clerkConfigured } from './host-auth';
import { contentSecurityPolicy } from './security';
import { callCredentials, callConfigured } from './calls';
import { config, secret, hash, equal } from './config';
import { state, exclusive, refreshStatus, participantPresence, reportPresence, roomPath, participantPath, recordingPath, chunkPath, roomRecordings, roomParticipants, recordingChunks, type RoomRow, type ParticipantRow, type RecordingRow, type ChunkRow } from './state';
import { objectKey, signPut, storage, putObject, publishObject } from './storage';
import { byteRange } from './range';
import type { Context } from 'hono';
import { recordingStream, exportJob, getJob } from './export';
import { signalTicket } from './signals';
import { runtime } from './runtime';
import { connections } from './connections';

const id = z.uuid();
const number = z.number().finite();
const chunkInput = () => z.object({ seq: z.number().int().min(0).max(100000), size: z.number().int().min(1).max(config.maxChunkBytes), checksum: z.string().regex(/^[a-f0-9]{64}$/) });
const credential = z.object({ participantId: id, token: z.string().min(32).max(160) });
function hashBytes(value: Uint8Array) { return createHash('sha256').update(value).digest('hex'); }
function fail(message: string, status: 400 | 401 | 403 | 404 | 409 | 503 = 400): never { throw new HTTPException(status, { message }); }
async function roomById(value: string) { return await state.get<RoomRow>(roomPath(value)) || fail('Studio not found', 404); }
const loginAttempts = new Map<string, { count: number; reset: number }>();
export const app = new Hono<{ Variables: { recordingLocked: boolean } }>();
app.onError((error, c) => {
  if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
  if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: 'Invalid request', details: error instanceof z.ZodError ? error.issues.map(i => i.path.join('.')) : undefined }, 400);
  // Never log SDK errors, signed URLs, request bodies, or credential values.
  console.error('Request failed:', c.req.method, c.req.routePath, error.name);
  return c.json({ error: 'Operation failed. Check server configuration and storage connectivity.' }, 503);
});
app.use('/api/*', async (c, next) => {
  const limit = c.req.path.endsWith('/proxy') ? config.maxChunkBytes : 32 * 1024;
  return bodyLimit({ maxSize: limit, onError: c => c.json({ error: 'Request too large' }, 413) })(c, next);
});
app.use('*', async (c, next) => {
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Permissions-Policy', 'camera=(self), microphone=(self)');
  c.header('Content-Security-Policy', contentSecurityPolicy(config.authProvider === 'clerk' ? config.clerkPublishableKey : '', !config.serverless));
  if (c.req.path.startsWith('/api')) c.header('Cache-Control', 'no-store');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const origin = c.req.header('Origin');
    if (origin && origin !== config.origin && !config.allowedOrigins.includes(origin)) return c.json({ error: 'Origin not allowed' }, 403);
    if (!c.req.path.endsWith('/proxy') && Number(c.req.header('content-length') || 0) > 32 * 1024) return c.json({ error: 'Request too large' }, 413);
  }
  await next();
});
async function isAdmin(c: Context) {
  if (config.authProvider === 'clerk') return !!await hostIdentity(c);
  const token = getCookie(c, 'studio_admin');
  const session = token ? await state.get<{ expires: number }>(`admins/${hash(token)}`) : null;
  return !!session && session.expires > Date.now();
}
async function admin(c: any) { if (!await isAdmin(c)) fail('Host login required', 401); }
export async function participant(c: any, room: string): Promise<ParticipantRow> {
  const participantId = c.req.header('X-Participant-Id') || '';
  if (!id.safeParse(participantId).success) fail('Participant authorization required', 401);
  const token = c.req.header('X-Participant-Token') || c.req.header('Authorization')?.replace(/^Bearer /, '') || '';
  const p = await state.get<ParticipantRow>(participantPath(room, participantId));
  if (!p || !equal(p.token_hash, hash(token))) fail('Participant authorization required', 401);
  return p;
}
async function isRoomOwner(c: Context, room: string) {
  if (config.authProvider !== 'clerk') return isAdmin(c);
  const user = await hostIdentity(c);
  return !!user && (await roomById(room)).owner_id === user.id;
}
async function host(c: Context, room: string) {
  if (config.authProvider === 'clerk') { if (!await isRoomOwner(c, room)) fail('Only the signed-in studio owner can control this session', 403); }
  else if (!await isAdmin(c) && !(await participant(c, room)).is_host) fail('Only the host can control recording', 403);
}
async function member(c: Context, room: string) { if (!await isRoomOwner(c, room)) await participant(c, room); }
async function recording(c: any) {
  const rec = await state.get<RecordingRow>(recordingPath(c.req.param('room'), c.req.param('recording')));
  if (!rec) fail('Recording not found', 404);
  return refreshStatus(rec);
}
async function owner(c: any, rec: RecordingRow) {
  const p = await participant(c, rec.room);
  if (p.id !== rec.participant) fail('This recording belongs to another participant', 403);
  return p;
}
// Hono middleware sees only parameters declared in its own path pattern.
app.use('/api/rooms/:room/recordings/:recording/*', async (c, next) => {
  const room = c.req.param('room'), rec = c.req.param('recording');
  if (!id.safeParse(room).success) fail('Studio not found', 404);
  if (!id.safeParse(rec).success) fail('Recording not found', 404);
  c.set('recordingLocked', true);
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();
  return exclusive(`recording:${room}:${rec}`, next);
});
// Uploads hold only their source lock and cannot delay room heartbeats/control.
app.use('/api/rooms/:room/*', async (c, next) => {
  if (!id.safeParse(c.req.param('room')).success) fail('Studio not found', 404);
  if (c.get('recordingLocked') || ['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();
  return exclusive(`room:${c.req.param('room')}`, next);
});
app.get('/api/health', c => c.json({ ok: true }));
app.route('/api/connections', connections);
app.get('/api/config', async c => c.json({ authenticated: await isAdmin(c), authProvider: config.authProvider, clerkPublishableKey: config.authProvider === 'clerk' ? config.clerkPublishableKey : '', clerkConfigured: clerkConfigured(), passwordConfigured: config.authProvider === 'legacy' && !!config.hostPassword, googleConfigured: config.authProvider === 'legacy' && googleConfigured(), callProvider: config.callProvider, callConfigured: callConfigured(), remuxAvailable: !config.serverless, maxParticipants: config.maxParticipants, maxChunkBytes: config.maxChunkBytes }));
app.use('/api/auth/google/*', async (c, next) => { if (config.authProvider !== 'legacy') fail('Use Clerk to sign in', 404); await next(); });
app.route('/api/auth/google', createGoogleAuth());
app.get('/api/time', c => c.json({ now: Date.now() }));
app.post('/api/login', async c => {
  if (config.authProvider !== 'legacy') fail('Use Clerk to sign in', 401);
  if (!config.hostPassword) fail('Set HOST_PASSWORD in .env before creating studios.', 503);
  const ip = c.req.header('x-forwarded-for')?.split(',')[0] || 'local';
  if (loginAttempts.size > 10000) { for (const [key, value] of loginAttempts) if (value.reset < Date.now()) loginAttempts.delete(key); }
  let attempt = loginAttempts.get(ip);
  if (!attempt || attempt.reset < Date.now()) { attempt = { count: 0, reset: Date.now() + 60000 }; loginAttempts.set(ip, attempt); }
  if (++attempt.count > 10) return c.json({ error: 'Too many attempts. Try again in a minute.' }, 429);
  const { password } = z.object({ password: z.string().max(500) }).parse(await c.req.json());
  if (!equal(password, config.hostPassword)) fail('Incorrect password', 401);
  await issueSession(c);
  return c.json({ ok: true });
});
app.post('/api/logout', async c => {
  const token = getCookie(c, 'studio_admin');
  if (token) await state.remove(`admins/${hash(token)}`);
  deleteCookie(c, 'studio_admin', { path: '/' });
  return c.json({ ok: true });
});
app.get('/api/storage', async c => { await admin(c); if (!runtime()?.bucket) await storage(); return c.json({ configured: true }); });
app.get('/api/rooms', async c => {
  await admin(c);
  const user = await hostIdentity(c);
  const rooms = (await state.list<RoomRow>('rooms/')).filter(room => config.authProvider !== 'clerk' || room.owner_id === user?.id).sort((a, b) => b.created - a.created).slice(0, 100);
  return c.json(await Promise.all(rooms.map(async r => {
    const recordings = await Promise.all((await roomRecordings(r.id)).map(refreshStatus));
    return { id: r.id, name: r.name, created: r.created, take: r.take, recording: r.recording, closed: r.closed, pending_recordings: recordings.filter(x => !['complete', 'empty'].includes(x.status)).length, complete_recordings: recordings.filter(x => x.status === 'complete').length };
  })));
});
app.post('/api/rooms', async c => {
  await admin(c);
  const { name } = z.object({ name: z.string().trim().min(1).max(100) }).parse(await c.req.json());
  const room = crypto.randomUUID(), hostToken = secret(), guestToken = secret();
  await state.put<RoomRow>(roomPath(room), { ...(config.authProvider === 'clerk' ? { owner_id: (await hostIdentity(c))!.id } : {}), id: room, name, host_hash: hash(hostToken), guest_hash: hash(guestToken), created: Date.now(), take: 0, recording: 0, started: null, closed: 0, invite_expires: Date.now() + 86400000, takes: [] });
  return c.json({ id: room, hostToken, guestToken }, 201);
});
app.post('/api/rooms/:room/invite', async c => {
  await host(c, c.req.param('room'));
  const token = secret(), room = await roomById(c.req.param('room')), expires = Date.now() + 86400000;
  await state.put(roomPath(room.id), { ...room, guest_hash: hash(token), invite_expires: expires });
  return c.json({ token, expires });
});
app.post('/api/rooms/:room/host-link', async c => {
  await host(c, c.req.param('room'));
  const room = await roomById(c.req.param('room')), token = secret();
  await state.put(roomPath(room.id), { ...room, host_hash: hash(token) });
  return c.json({ token });
});
app.post('/api/rooms/:room/join', async c => {
  let room = await roomById(c.req.param('room'));
  const clerkUser = await hostIdentity(c);
  const input = z.object({ name: z.string().trim().min(1).max(60), capability: z.string().max(160).optional(), resume: credential.optional() }).parse(await c.req.json());
  let p: ParticipantRow | null = null;
  const token = input.resume?.token || secret();
  const active = (await roomParticipants(room.id)).filter(p => participantPresence(p.id).heartbeat > Date.now() - 15000);
  if (input.resume) {
    p = await state.get<ParticipantRow>(participantPath(room.id, input.resume.participantId));
    if (!p || !equal(p.token_hash, hash(token))) fail('Saved participant credentials are invalid', 401);
    if (config.authProvider === 'clerk' && p.is_host) {
      if (!clerkUser || room.owner_id && room.owner_id !== clerkUser.id) fail('Sign in as this studio’s owner to rejoin as host', 401);
      if (!room.owner_id) { room = { ...room, owner_id: clerkUser.id }; await state.put(roomPath(room.id), room); }
    }
    if (room.closed && !p.is_host) fail('This studio is closed. Your saved uploads can still finish.', 403);
  } else {
    const capabilityHash = hash(input.capability || '');
    const isHost = config.authProvider === 'clerk'
      ? !!clerkUser && (room.owner_id === clerkUser.id || !room.owner_id && equal(room.host_hash, capabilityHash))
      : equal(room.host_hash, capabilityHash) || await isAdmin(c);
    if (isHost && config.authProvider === 'clerk' && !room.owner_id) { room = { ...room, owner_id: clerkUser!.id }; await state.put(roomPath(room.id), room); }
    if (!isHost && (room.closed || room.invite_expires < Date.now())) fail('This invitation has expired or the studio is closed.', 403);
    if (!isHost && !equal(room.guest_hash, capabilityHash)) fail('This invitation is invalid or expired', 403);
    if (active.length >= config.maxParticipants) fail('This studio supports four active participants', 409);
    p = { id: crypto.randomUUID(), room: room.id, name: input.name, token_hash: hash(token), is_host: +isHost };
    await state.put(participantPath(p.room, p.id), p);
  }
  if (active.filter(other => other.id !== p.id).length >= config.maxParticipants) fail('This studio supports four active participants', 409);
  reportPresence(p.id, { ...participantPresence(p.id), heartbeat: Date.now(), ready: 0, recording_take: null });
  return c.json({ participantId: p.id, token, isHost: !!p.is_host, name: p.name, roomName: room.name, callProvider: config.callProvider });
});
app.post('/api/rooms/:room/call', async c => {
  const p = await participant(c, c.req.param('room'));
  const room = await roomById(p.room);
  if (room.closed) fail('This studio is closed', 409);
  return c.json(await callCredentials(room, p));
});
app.post('/api/rooms/:room/signals/ticket', async c => {
  const p = await participant(c, c.req.param('room'));
  if (!config.serverless || config.callProvider !== 'p2p') fail('P2P signaling requires the Worker deployment', 409);
  if ((await roomById(p.room)).closed) fail('This studio is closed', 409);
  return c.json({ ticket: await signalTicket(p) });
});
app.post('/api/rooms/:room/closed', async c => {
  await host(c, c.req.param('room'));
  const room = await roomById(c.req.param('room'));
  const { closed } = z.object({ closed: z.boolean() }).parse(await c.req.json());
  if (closed && room.recording) fail('Stop the take before closing the studio', 409);
  await state.put(roomPath(room.id), { ...room, closed: +closed });
  return c.json({ ok: true, closed });
});
app.post('/api/rooms/:room/leave', async c => {
  const p = await participant(c, c.req.param('room'));
  reportPresence(p.id, { ...participantPresence(p.id), heartbeat: 0, ready: 0 });
  return c.json({ ok: true });
});
app.get('/api/rooms/:room', async c => {
  await member(c, c.req.param('room'));
  const room = await roomById(c.req.param('room'));
  const participants = (await roomParticipants(room.id)).map(p => ({ id: p.id, name: p.name, is_host: p.is_host, ...participantPresence(p.id) }));
  const recordings = await Promise.all((await roomRecordings(room.id)).sort((a, b) => a.started - b.started || a.kind.localeCompare(b.kind)).map(async r => {
    const chunks = await recordingChunks(room.id, r.id), uploaded = chunks.filter(c => c.uploaded);
    return { ...await refreshStatus(r), name: participants.find(p => p.id === r.participant)?.name, bytes: uploaded.reduce((n, c) => n + c.size, 0), uploaded: uploaded.length };
  }));
  return c.json({ canManage: config.authProvider === 'clerk' ? await isRoomOwner(c, room.id) : !!(await isAdmin(c) || (await participant(c, room.id)).is_host), id: room.id, name: room.name, take: room.take, recording: !!room.recording, started: room.started, closed: !!room.closed, takes: [...room.takes].reverse(), participants, recordings });
});
app.post('/api/rooms/:room/heartbeat', async c => {
  const p = await participant(c, c.req.param('room'));
  const input = z.object({ ready: z.boolean().default(false), recordingTake: z.number().int().positive().nullable().default(null), detail: z.object({ capture: z.string().max(100).optional(), freeBytes: z.number().min(0).optional(), pendingBytes: z.number().min(0).optional(), persistent: z.boolean().optional(), error: z.string().max(250).optional() }).default({}) }).parse(await c.req.json());
  reportPresence(p.id, { heartbeat: Date.now(), ready: +input.ready, recording_take: input.recordingTake, detail: JSON.stringify(input.detail) });
  return c.json({ ok: true, now: Date.now() });
});
app.post('/api/rooms/:room/control', async c => {
  await host(c, c.req.param('room'));
  const { action } = z.object({ action: z.enum(['start', 'stop']) }).parse(await c.req.json());
  const room = await roomById(c.req.param('room'));
  if (action === 'start') {
    if (room.closed) fail('Reopen this studio before recording', 409);
    if (!runtime()?.bucket) await storage();
    if (room.recording) fail('Already recording', 409);
    const active = (await roomParticipants(room.id)).map(p => participantPresence(p.id)).filter(p => p.heartbeat > Date.now() - 15000);
    if (!active.length || active.some(p => !p.ready)) fail('Wait until every connected participant is ready', 409);
    const started = Date.now() + 2000, take = room.take + 1;
    // Take creation and the room's control state commit in one object write.
    await state.put(roomPath(room.id), { ...room, recording: 1, take, started, takes: [...room.takes, { take, started, stopped: null }] });
  } else {
    await state.put(roomPath(room.id), { ...room, recording: 0, takes: room.takes.map(t => t.take === room.take ? { ...t, stopped: t.stopped ?? Date.now() } : t) });
  }
  return c.json({ ok: true });
});
app.post('/api/rooms/:room/recordings', async c => {
  const p = await participant(c, c.req.param('room'));
  const room = await roomById(p.room);
  const input = z.object({ id, take: z.number().int().positive(), kind: z.enum(['av', 'pcm']), mime: z.enum(['video/webm', 'video/mp4', 'audio/webm', 'audio/mp4', 'audio/pcm']), sampleRate: z.number().int().min(8000).max(192000).optional(), started: number.min(0) }).parse(await c.req.json());
  const existing = await state.get<RecordingRow>(recordingPath(room.id, input.id));
  if (existing) {
    await owner(c, existing);
    if (existing.room !== room.id || existing.take !== input.take || existing.kind !== input.kind || existing.mime !== input.mime || existing.started !== input.started || existing.sample_rate !== (input.sampleRate || null)) fail('Recording metadata conflicts with the registered source', 409);
    return c.json({ id: existing.id });
  }
  // A recovered local take can register after the room has stopped.
  if (input.take > room.take || (input.kind === 'pcm' && !input.sampleRate)) fail('Invalid take or sample rate');
  if ((input.kind === 'pcm') !== (input.mime === 'audio/pcm')) fail('Track kind and encoding do not match');
  await state.put<RecordingRow>(recordingPath(p.room, input.id), { id: input.id, room: p.room, participant: p.id, take: input.take, kind: input.kind, mime: input.mime, sample_rate: input.sampleRate || null, started: input.started, stopped: null, expected: null, status: 'recording', interrupted: 0 });
  return c.json({ id: input.id }, 201);
});
app.post('/api/rooms/:room/recordings/:recording/chunks', async c => {
  const rec = await recording(c); await owner(c, rec);
  const input = chunkInput().parse(await c.req.json());
  if (rec.kind === 'pcm' && input.size % 2) fail('16-bit PCM chunks must contain whole samples');
  if (rec.expected !== null && input.seq >= rec.expected) fail('Chunk sequence exceeds finalized manifest', 409);
  const path = chunkPath(rec.room, rec.id, input.seq);
  const previous = await state.get<ChunkRow>(path);
  if (previous && (previous.checksum !== input.checksum || previous.size !== input.size)) fail('Chunk conflicts with previously registered bytes', 409);
  if (previous?.uploaded) return c.json({ uploaded: true });
  const key = await objectKey(rec.room, rec.participant, rec.take, rec.id, input.seq, input.checksum);
  const uploadKey = await objectKey(rec.room, rec.participant, rec.take, rec.id, input.seq, input.checksum, true);
  if (!previous) await state.put<ChunkRow>(path, { recording: rec.id, ...input, object_key: key, upload_key: uploadKey, uploaded: 0 });
  if (runtime()?.variables.LOCAL_RELAY_ONLY === 'true') return c.json({ uploaded: false, relay: true });
  // Keys come entirely from authenticated ownership and registered bytes, never a client-supplied path.
  return c.json({ uploaded: false, url: await signPut(uploadKey, input.size, input.checksum), headers: { 'Content-Type': 'application/octet-stream', 'x-amz-meta-sha256': input.checksum } });
});
app.post('/api/rooms/:room/recordings/:recording/chunks/:seq/proxy', async c => {
  const rec = await recording(c); await owner(c, rec);
  const seq = z.coerce.number().int().min(0).max(100000).parse(c.req.param('seq'));
  const chunk = await state.get<ChunkRow>(chunkPath(rec.room, rec.id, seq));
  if (!chunk) fail('Register the chunk before uploading', 404);
  if (chunk.uploaded) return c.json({ ok: true });
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length !== chunk.size || hashBytes(bytes) !== chunk.checksum) fail('Upload bytes do not match the registered checksum', 409);
  await putObject(chunk.upload_key, bytes, chunk.checksum);
  return c.json({ ok: true });
});
app.post('/api/rooms/:room/recordings/:recording/chunks/:seq/confirm', async c => {
  const rec = await recording(c); await owner(c, rec);
  const seq = z.coerce.number().int().min(0).max(100000).parse(c.req.param('seq'));
  const path = chunkPath(rec.room, rec.id, seq), chunk = await state.get<ChunkRow>(path);
  if (!chunk) fail('Chunk has not been registered', 404);
  if (!chunk.uploaded) {
    if (!await publishObject(chunk.upload_key, chunk.object_key, chunk.size, chunk.checksum)) fail('Uploaded object does not match the manifest', 409);
    await state.put(path, { ...chunk, uploaded: 1 });
  }
  return c.json({ ok: true });
});
app.post('/api/rooms/:room/recordings/:recording/finish', async c => {
  const rec = await recording(c); await owner(c, rec);
  const input = z.object({ expected: z.number().int().min(0).max(100001), stopped: number.min(rec.started), interrupted: z.boolean() }).parse(await c.req.json());
  if (rec.expected !== null && (rec.expected !== input.expected || rec.stopped !== input.stopped || !!rec.interrupted !== input.interrupted)) fail('Finalized recording manifest cannot change', 409);
  if ((await recordingChunks(rec.room, rec.id)).some(chunk => chunk.seq >= input.expected)) fail('Manifest omits registered chunks', 409);
  if (rec.expected === null) await state.put(recordingPath(rec.room, rec.id), { ...rec, expected: input.expected, stopped: input.stopped, interrupted: +input.interrupted });
  return c.json({ ok: true, interrupted: input.interrupted });
});
// Tickets allow ordinary streamed browser downloads without putting participant credentials in URLs.
type Download = { room: string; recording: string; export_id: string | null; expires: number };
async function ticketFor(room: string, recording: string, exportId: string | null = null) {
  const token = secret();
  await state.put<Download>(`downloads/${hash(token)}`, { room, recording, export_id: exportId, expires: Date.now() + 300000 });
  return token;
}
app.post('/api/rooms/:room/recordings/:recording/download', async c => {
  await member(c, c.req.param('room'));
  const rec = await recording(c);
  if (!await isRoomOwner(c, rec.room)) { const p = await participant(c, rec.room); if ((config.authProvider === 'clerk' || !p.is_host) && p.id !== rec.participant) fail('Only the host can download another participant’s originals', 403); }
  if (rec.status !== 'complete') fail('Wait for all recording chunks to upload', 409);
  const { finalized, preview } = z.object({ finalized: z.boolean().optional(), preview: z.boolean().optional() }).parse(await c.req.json());
  if (finalized && rec.kind === 'av') {
    if (config.serverless) fail('Remux locally with FFmpeg after downloading the original.', 409);
    const job = await exportJob(rec);
    return c.json({ job: { id: job.id, status: job.status, error: job.error } });
  }
  const ticket = await ticketFor(rec.room, rec.id);
  return c.json({ url: `/api/${preview ? 'previews' : 'downloads'}/${ticket}` });
});
app.get('/api/rooms/:room/exports/:job', async c => {
  await member(c, c.req.param('room'));
  const job = getJob(c.req.param('job'));
  if (!job || job.room !== c.req.param('room')) fail('Export not found', 404);
  if (!await isRoomOwner(c, job.room)) { const p = await participant(c, job.room); const rec = (await state.get<RecordingRow>(recordingPath(job.room, job.recording)))!; if ((config.authProvider === 'clerk' || !p.is_host) && p.id !== rec.participant) fail('Only the host can download another participant’s originals', 403); }
  if (job.status !== 'complete') return c.json({ status: job.status, error: job.error });
  const ticket = await ticketFor(job.room, job.recording, job.id);
  return c.json({ status: job.status, url: `/api/downloads/${ticket}` });
});
async function serveMedia(c: Context, inline: boolean) {
  const ticket = await state.get<Download>(`downloads/${hash(c.req.param('ticket') || '')}`);
  if (!ticket || ticket.expires <= Date.now()) fail('Download link expired', 401);
  const rec = (await state.get<RecordingRow>(recordingPath(ticket.room, ticket.recording)))!;
  const extension = ticket.export_id ? 'mkv' : rec.kind === 'pcm' ? 'wav' : rec.mime.split('/')[1];
  c.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="take-${rec.take}-${rec.participant.slice(0, 8)}-${rec.kind}.${extension}"`);
  c.header('Content-Type', rec.kind === 'pcm' ? 'audio/wav' : ticket.export_id ? 'video/x-matroska' : rec.mime);
  let file: ReturnType<typeof Bun.file> | undefined;
  const chunks = ticket.export_id ? [] : await recordingChunks(rec.room, rec.id);
  if (ticket.export_id) {
    const job = getJob(ticket.export_id);
    if (!job?.path || job.status !== 'complete') fail('Export unavailable', 404);
    file = Bun.file(job.path);
  }
  const size = file ? file.size : chunks.reduce((n, chunk) => n + chunk.size, 0) + (rec.kind === 'pcm' ? 44 : 0);
  c.header('Accept-Ranges', 'bytes');
  const requested = c.req.header('Range');
  const range = requested ? byteRange(requested, size) : undefined;
  if (requested && !range) {
    c.header('Content-Range', `bytes */${size}`);
    return c.body(null, 416);
  }
  if (range) c.header('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  c.header('Content-Length', String(range ? range.end - range.start + 1 : size));
  return c.body(file ? (range ? file.slice(range.start, range.end + 1) : file).stream() : recordingStream(rec, chunks, range), range ? 206 : 200);
}
app.get('/api/downloads/:ticket', c => serveMedia(c, false));
app.get('/api/previews/:ticket', c => serveMedia(c, true));
app.get('/api/rooms/:room/manifest', async c => {
  await member(c, c.req.param('room'));
  const room = await roomById(c.req.param('room'));
  const p = await isRoomOwner(c, room.id) ? undefined : await participant(c, room.id);
  const recordings = (await roomRecordings(room.id)).sort((a, b) => a.started - b.started).filter(r => !p || config.authProvider === 'legacy' && p.is_host || r.participant === p.id);
  const takes = room.takes;
  const participants = (await roomParticipants(room.id)).map(p => ({ id: p.id, name: p.name, is_host: p.is_host }));
  const sources = await Promise.all(recordings.map(async r => {
    const chunks = (await recordingChunks(room.id, r.id)).map(({ seq, size, checksum, object_key, uploaded }) => ({ seq, size, checksum, object_key, uploaded }));
    return { ...await refreshStatus(r), offsetMs: r.started - (takes.find(t => t.take === r.take)?.started || r.started), durationMs: r.stopped === null ? null : r.stopped - r.started, audio: r.kind === 'pcm' ? { sampleRate: r.sample_rate, channels: 1, encoding: 'pcm_s16le', samples: chunks.reduce((n, c) => n + c.size, 0) / 2 } : undefined, downloadEndpoint: `/api/rooms/${room.id}/recordings/${r.id}/download`, chunks };
  }));
  return c.json({ version: 2, generatedAt: Date.now(), room: { id: room.id, name: room.name, closed: !!room.closed }, participants, takes, timing: { unit: 'milliseconds', clock: 'estimated server epoch', alignment: 'approximate; client monotonic time mapped to server epoch', driftCorrection: false }, recordings: sources });
});
app.all('/api/*', c => c.json({ error: 'Not found' }, 404));
