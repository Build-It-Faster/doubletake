import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, deleteCookie } from 'hono/cookie';
import { serveStatic } from 'hono/bun';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { createGoogleAuth, googleConfigured, issueSession } from './auth';
import { callCredentials, callConfigured } from './calls';
import { config, secret, hash, equal } from './config';
import { db, refreshStatus, type RoomRow, type ParticipantRow, type RecordingRow, type ChunkRow } from './db';
import { objectKey, signPut, verifyObject, storage, putObject } from './storage';
import { byteRange } from './range';
import type { Context } from 'hono';
import { recordingStream, exportJob, getJob } from './export';

const id = z.uuid();
const number = z.number().finite();
const chunkInput = z.object({ seq: z.number().int().min(0).max(100000), size: z.number().int().min(1).max(config.maxChunkBytes), checksum: z.string().regex(/^[a-f0-9]{64}$/) });
const credential = z.object({ participantId: id, token: z.string().min(32).max(160) });
function hashBytes(value: Uint8Array) { return new Bun.CryptoHasher('sha256').update(value).digest('hex'); }
function fail(message: string, status: 400 | 401 | 403 | 404 | 409 | 503 = 400): never { throw new HTTPException(status, { message }); }
function roomById(value: string) { return db.query<RoomRow, [string]>('SELECT * FROM rooms WHERE id=?').get(value) || fail('Studio not found', 404); }
function roomSettings(room: string) { return db.query<{ closed: number; invite_expires: number }, [string]>('SELECT closed,invite_expires FROM room_settings WHERE room=?').get(room) || { closed: 0, invite_expires: 0 }; }
const loginAttempts = new Map<string, { count: number; reset: number }>();
export const app = new Hono();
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
  c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' https: wss: ws:; media-src 'self' blob:; img-src 'self' data:; worker-src 'self' blob:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  if (c.req.path.startsWith('/api')) c.header('Cache-Control', 'no-store');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const origin = c.req.header('Origin');
    if (origin && origin !== config.origin && !config.allowedOrigins.includes(origin)) return c.json({ error: 'Origin not allowed' }, 403);
    if (!c.req.path.endsWith('/proxy') && Number(c.req.header('content-length') || 0) > 32 * 1024) return c.json({ error: 'Request too large' }, 413);
  }
  await next();
});
function isAdmin(c: any) {
  const token = getCookie(c, 'studio_admin');
  return !!token && !!db.query('SELECT token FROM admins WHERE token=? AND expires>?').get(hash(token), Date.now());
}
function admin(c: any) { if (!isAdmin(c)) fail('Host login required', 401); }
function participant(c: any, room: string): ParticipantRow {
  const participantId = c.req.header('X-Participant-Id') || '';
  const token = c.req.header('Authorization')?.replace(/^Bearer /, '') || '';
  const p = db.query<ParticipantRow, [string, string]>('SELECT * FROM participants WHERE id=? AND room=?').get(participantId, room);
  if (!p || !equal(p.token_hash, hash(token))) fail('Participant authorization required', 401);
  return p;
}
function host(c: any, room: string) { if (!isAdmin(c) && !participant(c, room).is_host) fail('Only the host can control recording', 403); }
function member(c: any, room: string) { if (!isAdmin(c)) participant(c, room); }
function recording(c: any) {
  const rec = db.query<RecordingRow, [string, string]>('SELECT * FROM recordings WHERE id=? AND room=?').get(c.req.param('recording'), c.req.param('room'));
  if (!rec) fail('Recording not found', 404);
  return rec;
}
function owner(c: any, rec: RecordingRow) {
  const p = participant(c, rec.room);
  if (p.id !== rec.participant) fail('This recording belongs to another participant', 403);
  return p;
}
app.get('/api/health', c => c.json({ ok: true }));
app.get('/api/config', c => c.json({ authenticated: isAdmin(c), passwordConfigured: !!config.hostPassword, googleConfigured: googleConfigured(), callProvider: config.callProvider, callConfigured: callConfigured(), maxParticipants: config.maxParticipants, maxChunkBytes: config.maxChunkBytes }));
app.route('/api/auth/google', createGoogleAuth());
app.get('/api/time', c => c.json({ now: Date.now() }));
app.post('/api/login', async c => {
  if (!config.hostPassword) fail('Set HOST_PASSWORD in .env before creating studios.', 503);
  const ip = c.req.header('x-forwarded-for')?.split(',')[0] || 'local';
  if (loginAttempts.size > 10000) { for (const [key, value] of loginAttempts) if (value.reset < Date.now()) loginAttempts.delete(key); }
  let attempt = loginAttempts.get(ip);
  if (!attempt || attempt.reset < Date.now()) { attempt = { count: 0, reset: Date.now() + 60000 }; loginAttempts.set(ip, attempt); }
  if (++attempt.count > 10) return c.json({ error: 'Too many attempts. Try again in a minute.' }, 429);
  const { password } = z.object({ password: z.string().max(500) }).parse(await c.req.json());
  if (!equal(password, config.hostPassword)) fail('Incorrect password', 401);
  issueSession(c);
  return c.json({ ok: true });
});
app.post('/api/logout', c => {
  const token = getCookie(c, 'studio_admin');
  if (token) db.run('DELETE FROM admins WHERE token=?', [hash(token)]);
  deleteCookie(c, 'studio_admin', { path: '/' });
  return c.json({ ok: true });
});
app.get('/api/storage', async c => { admin(c); await storage(); return c.json({ configured: true }); });
app.get('/api/rooms', c => {
  admin(c);
  return c.json(db.query(`SELECT r.id,r.name,r.created,r.take,r.recording,COALESCE(s.closed,0) closed,(SELECT COUNT(*) FROM recordings x WHERE x.room=r.id AND x.status NOT IN ('complete','empty')) pending_recordings,(SELECT COUNT(*) FROM recordings x WHERE x.room=r.id AND x.status='complete') complete_recordings FROM rooms r LEFT JOIN room_settings s ON s.room=r.id ORDER BY r.created DESC LIMIT 100`).all());
});
app.post('/api/rooms', async c => {
  admin(c);
  const { name } = z.object({ name: z.string().trim().min(1).max(100) }).parse(await c.req.json());
  const room = crypto.randomUUID(), hostToken = secret(), guestToken = secret();
  db.run('INSERT INTO rooms(id,name,host_hash,guest_hash,created) VALUES(?,?,?,?,?)', [room, name, hash(hostToken), hash(guestToken), Date.now()]);
  db.run('INSERT INTO room_settings VALUES(?,0,?)', [room, Date.now() + 86400000]);
  return c.json({ id: room, hostToken, guestToken }, 201);
});
app.post('/api/rooms/:room/invite', c => {
  host(c, c.req.param('room'));
  const token = secret();
  const room = roomById(c.req.param('room'));
  const expires = Date.now() + 86400000;
  db.run('UPDATE rooms SET guest_hash=? WHERE id=?', [hash(token), room.id]);
  db.run('INSERT INTO room_settings VALUES(?,0,?) ON CONFLICT(room) DO UPDATE SET invite_expires=excluded.invite_expires', [room.id, expires]);
  return c.json({ token, expires });
});
app.post('/api/rooms/:room/host-link', c => {
  admin(c);
  const room = roomById(c.req.param('room'));
  const token = secret();
  db.run('UPDATE rooms SET host_hash=? WHERE id=?', [hash(token), room.id]);
  return c.json({ token });
});
app.post('/api/rooms/:room/join', async c => {
  const room = roomById(c.req.param('room'));
  const settings = roomSettings(room.id);
  const input = z.object({ name: z.string().trim().min(1).max(60), capability: z.string().max(160).optional(), resume: credential.optional() }).parse(await c.req.json());
  let p: ParticipantRow | null = null;
  let token = input.resume?.token || secret();
  if (input.resume) {
    p = db.query<ParticipantRow, [string, string]>('SELECT * FROM participants WHERE id=? AND room=?').get(input.resume.participantId, room.id);
    if (!p || !equal(p.token_hash, hash(token))) fail('Saved participant credentials are invalid', 401);
    if (settings.closed && !p.is_host) fail('This studio is closed. Your saved uploads can still finish.', 403);
  } else {
    const capabilityHash = hash(input.capability || '');
    const isHost = equal(room.host_hash, capabilityHash) || isAdmin(c);
    if (!isHost && (settings.closed || settings.invite_expires < Date.now())) fail('This invitation has expired or the studio is closed.', 403);
    if (!isHost && !equal(room.guest_hash, capabilityHash)) fail('This invitation is invalid or expired', 403);
    if (db.query<{ n: number }, [string, number]>('SELECT COUNT(*) n FROM participants WHERE room=? AND heartbeat>?').get(room.id, Date.now() - 15000)?.n! >= config.maxParticipants) fail('This studio supports four active participants', 409);
    p = { id: crypto.randomUUID(), room: room.id, name: input.name, token_hash: hash(token), is_host: +isHost, heartbeat: Date.now() };
    db.run('INSERT INTO participants VALUES(?,?,?,?,?,?)', [p.id, p.room, p.name, p.token_hash, p.is_host, p.heartbeat]);
  }
  const others = db.query<{ n: number }, [string, string, number]>('SELECT COUNT(*) n FROM participants WHERE room=? AND id<>? AND heartbeat>?').get(room.id, p.id, Date.now() - 15000)!.n;
  if (others >= config.maxParticipants) fail('This studio supports four active participants', 409);
  db.run('UPDATE participants SET heartbeat=? WHERE id=?', [Date.now(), p.id]);
  db.run('UPDATE participant_state SET ready=0,recording_take=NULL WHERE participant=?', [p.id]);
  return c.json({ participantId: p.id, token, isHost: !!p.is_host, name: p.name, roomName: room.name, callProvider: config.callProvider });
});
app.post('/api/rooms/:room/call', async c => {
  const p = participant(c, c.req.param('room'));
  if (roomSettings(p.room).closed) fail('This studio is closed', 409);
  return c.json(await callCredentials(roomById(p.room), p));
});
app.post('/api/rooms/:room/closed', async c => {
  host(c, c.req.param('room'));
  const room = roomById(c.req.param('room'));
  const { closed } = z.object({ closed: z.boolean() }).parse(await c.req.json());
  if (closed && room.recording) fail('Stop the take before closing the studio', 409);
  db.run('INSERT INTO room_settings VALUES(?,?,?) ON CONFLICT(room) DO UPDATE SET closed=excluded.closed', [room.id, +closed, Date.now()]);
  return c.json({ ok: true, closed });
});
app.post('/api/rooms/:room/leave', c => {
  const p = participant(c, c.req.param('room'));
  db.run('UPDATE participants SET heartbeat=0 WHERE id=?', [p.id]);
  db.run('UPDATE participant_state SET ready=0 WHERE participant=?', [p.id]);
  return c.json({ ok: true });
});
app.get('/api/rooms/:room', c => {
  member(c, c.req.param('room'));
  const room = roomById(c.req.param('room'));
  const participants = db.query("SELECT p.id,p.name,p.is_host,p.heartbeat,COALESCE(s.ready,0) ready,s.recording_take,s.detail FROM participants p LEFT JOIN participant_state s ON s.participant=p.id WHERE p.room=?").all(room.id);
  const recordings = db.query(`SELECT r.*,p.name,COALESCE((SELECT SUM(size) FROM chunks WHERE recording=r.id AND uploaded=1),0) bytes,(SELECT COUNT(*) FROM chunks WHERE recording=r.id AND uploaded=1) uploaded FROM recordings r JOIN participants p ON p.id=r.participant WHERE r.room=? ORDER BY r.started,r.kind`).all(room.id);
  return c.json({ id: room.id, name: room.name, take: room.take, recording: !!room.recording, started: room.started, closed: !!roomSettings(room.id).closed, takes: db.query('SELECT take,started,stopped FROM takes WHERE room=? ORDER BY take DESC').all(room.id), participants, recordings });
});
app.post('/api/rooms/:room/heartbeat', async c => {
  const p = participant(c, c.req.param('room'));
  const input = z.object({ ready: z.boolean().default(false), recordingTake: z.number().int().positive().nullable().default(null), detail: z.object({ capture: z.string().max(100).optional(), freeBytes: z.number().min(0).optional(), pendingBytes: z.number().min(0).optional(), persistent: z.boolean().optional(), error: z.string().max(250).optional() }).default({}) }).parse(await c.req.json());
  db.transaction(() => {
    db.run('UPDATE participants SET heartbeat=? WHERE id=?', [Date.now(), p.id]);
    db.run('INSERT INTO participant_state VALUES(?,?,?,?) ON CONFLICT(participant) DO UPDATE SET ready=excluded.ready,recording_take=excluded.recording_take,detail=excluded.detail', [p.id, +input.ready, input.recordingTake, JSON.stringify(input.detail)]);
  })();
  return c.json({ ok: true, now: Date.now() });
});
app.post('/api/rooms/:room/control', async c => {
  host(c, c.req.param('room'));
  const { action } = z.object({ action: z.enum(['start', 'stop']) }).parse(await c.req.json());
  const room = roomById(c.req.param('room'));
  if (action === 'start') {
    if (roomSettings(room.id).closed) fail('Reopen this studio before recording', 409);
    await storage();
    // Re-read inside the transaction: concurrent start requests must create one take.
    db.transaction(() => {
      const current = roomById(room.id);
      if (roomSettings(room.id).closed) fail('Reopen this studio before recording', 409);
      if (current.recording) fail('Already recording', 409);
      const active = db.query<{ ready: number }, [string, number]>('SELECT COALESCE(s.ready,0) ready FROM participants p LEFT JOIN participant_state s ON s.participant=p.id WHERE p.room=? AND p.heartbeat>?').all(room.id, Date.now() - 15000);
      if (!active.length || active.some(p => !p.ready)) fail('Wait until every connected participant is ready', 409);
      const started = Date.now() + 2000;
      db.run('UPDATE rooms SET recording=1,take=take+1,started=? WHERE id=?', [started, room.id]);
      db.run('INSERT INTO takes(room,take,started) VALUES(?,?,?)', [room.id, current.take + 1, started]);
    })();
  } else {
    db.transaction(() => {
      db.run('UPDATE rooms SET recording=0 WHERE id=?', [room.id]);
      db.run('UPDATE takes SET stopped=COALESCE(stopped,?) WHERE room=? AND take=?', [Date.now(), room.id, room.take]);
    })();
  }
  return c.json({ ok: true });
});
app.post('/api/rooms/:room/recordings', async c => {
  const p = participant(c, c.req.param('room'));
  const room = roomById(p.room);
  const input = z.object({ id, take: z.number().int().positive(), kind: z.enum(['av', 'pcm']), mime: z.enum(['video/webm', 'video/mp4', 'audio/webm', 'audio/mp4', 'audio/pcm']), sampleRate: z.number().int().min(8000).max(192000).optional(), started: number.min(0) }).parse(await c.req.json());
  const existing = db.query<RecordingRow, [string]>('SELECT * FROM recordings WHERE id=?').get(input.id);
  if (existing) {
    owner(c, existing);
    if (existing.room !== room.id || existing.take !== input.take || existing.kind !== input.kind || existing.mime !== input.mime || existing.started !== input.started || existing.sample_rate !== (input.sampleRate || null)) fail('Recording metadata conflicts with the registered source', 409);
    return c.json({ id: existing.id });
  }
  // A recovered local take can register after the room has stopped.
  if (input.take > room.take || (input.kind === 'pcm' && !input.sampleRate)) fail('Invalid take or sample rate');
  if ((input.kind === 'pcm') !== (input.mime === 'audio/pcm')) fail('Track kind and encoding do not match');
  db.run('INSERT INTO recordings(id,room,participant,take,kind,mime,sample_rate,started) VALUES(?,?,?,?,?,?,?,?)', [input.id, p.room, p.id, input.take, input.kind, input.mime, input.sampleRate || null, input.started]);
  return c.json({ id: input.id }, 201);
});
app.post('/api/rooms/:room/recordings/:recording/chunks', async c => {
  const rec = recording(c); owner(c, rec);
  const input = chunkInput.parse(await c.req.json());
  if (rec.kind === 'pcm' && input.size % 2) fail('16-bit PCM chunks must contain whole samples');
  const key = await objectKey(rec.room, rec.id, input.seq);
  const uploaded = db.transaction(() => {
    const latest = recording(c);
    if (latest.expected !== null && input.seq >= latest.expected) fail('Chunk sequence exceeds finalized manifest', 409);
    const previous = db.query<ChunkRow, [string, number]>('SELECT * FROM chunks WHERE recording=? AND seq=?').get(rec.id, input.seq);
    if (previous && (previous.checksum !== input.checksum || previous.size !== input.size)) fail('Chunk conflicts with previously registered bytes', 409);
    db.run('INSERT OR IGNORE INTO chunks(recording,seq,size,checksum,object_key) VALUES(?,?,?,?,?)', [rec.id, input.seq, input.size, input.checksum, key]);
    return !!previous?.uploaded;
  })();
  if (uploaded) return c.json({ uploaded: true });
  return c.json({ uploaded: false, url: await signPut(key, input.size, input.checksum), headers: { 'Content-Type': 'application/octet-stream', 'x-amz-meta-sha256': input.checksum } });
});
app.post('/api/rooms/:room/recordings/:recording/chunks/:seq/proxy', async c => {
  const rec = recording(c); owner(c, rec);
  const seq = z.coerce.number().int().min(0).parse(c.req.param('seq'));
  const chunk = db.query<ChunkRow, [string, number]>('SELECT * FROM chunks WHERE recording=? AND seq=?').get(rec.id, seq);
  if (!chunk) fail('Register the chunk before uploading', 404);
  if (chunk.uploaded) return c.json({ ok: true });
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length !== chunk.size || hashBytes(bytes) !== chunk.checksum) fail('Upload bytes do not match the registered checksum', 409);
  await putObject(chunk.object_key, bytes, chunk.checksum);
  return c.json({ ok: true });
});
app.post('/api/rooms/:room/recordings/:recording/chunks/:seq/confirm', async c => {
  const rec = recording(c); owner(c, rec);
  const seq = z.coerce.number().int().min(0).parse(c.req.param('seq'));
  const chunk = db.query<ChunkRow, [string, number]>('SELECT * FROM chunks WHERE recording=? AND seq=?').get(rec.id, seq);
  if (!chunk) fail('Chunk has not been registered', 404);
  if (!chunk.uploaded && !await verifyObject(chunk.object_key, chunk.size, chunk.checksum)) fail('Uploaded object does not match the manifest', 409);
  db.run('UPDATE chunks SET uploaded=1 WHERE recording=? AND seq=?', [rec.id, seq]);
  refreshStatus(rec.id);
  return c.json({ ok: true });
});
app.post('/api/rooms/:room/recordings/:recording/finish', async c => {
  const rec = recording(c); owner(c, rec);
  const input = z.object({ expected: z.number().int().min(0).max(100001), stopped: number.min(rec.started), interrupted: z.boolean() }).parse(await c.req.json());
  const latest = recording(c);
  if (latest.expected !== null && (latest.expected !== input.expected || latest.stopped !== input.stopped || !!latest.interrupted !== input.interrupted)) fail('Finalized recording manifest cannot change', 409);
  const outside = db.query('SELECT seq FROM chunks WHERE recording=? AND seq>=?').get(rec.id, input.expected);
  if (outside) fail('Manifest omits registered chunks', 409);
  db.run('UPDATE recordings SET expected=?,stopped=?,status=?,interrupted=? WHERE id=?', [input.expected, input.stopped, 'uploading', +input.interrupted, rec.id]);
  refreshStatus(rec.id);
  return c.json({ ok: true, interrupted: input.interrupted });
});
// Tickets allow ordinary streamed browser downloads without putting participant credentials in URLs.
db.exec('CREATE TABLE IF NOT EXISTS downloads (token TEXT PRIMARY KEY, recording TEXT, export_id TEXT, expires INTEGER NOT NULL)');
app.post('/api/rooms/:room/recordings/:recording/download', async c => {
  member(c, c.req.param('room'));
  const rec = recording(c);
  if (!isAdmin(c)) { const p = participant(c, rec.room); if (!p.is_host && p.id !== rec.participant) fail('Only the host can download another participant’s originals', 403); }
  if (rec.status !== 'complete') fail('Wait for all recording chunks to upload', 409);
  const { finalized, preview } = z.object({ finalized: z.boolean().optional(), preview: z.boolean().optional() }).parse(await c.req.json());
  if (finalized && rec.kind === 'av') {
    const job = exportJob(rec);
    return c.json({ job: { id: job.id, status: job.status, error: job.error } });
  }
  const ticket = secret();
  db.run('DELETE FROM downloads WHERE expires<?', [Date.now()]);
  db.run('INSERT INTO downloads VALUES(?,?,NULL,?)', [hash(ticket), rec.id, Date.now() + 300000]);
  return c.json({ url: `/api/${preview ? 'previews' : 'downloads'}/${ticket}` });
});
app.get('/api/rooms/:room/exports/:job', c => {
  member(c, c.req.param('room'));
  const job = getJob(c.req.param('job'));
  if (!job || job.room !== c.req.param('room')) fail('Export not found', 404);
  if (!isAdmin(c)) { const p = participant(c, job.room); const rec = db.query<RecordingRow, [string]>('SELECT * FROM recordings WHERE id=?').get(job.recording)!; if (!p.is_host && p.id !== rec.participant) fail('Only the host can download another participant’s originals', 403); }
  if (job.status !== 'complete') return c.json({ status: job.status, error: job.error });
  const ticket = secret();
  db.run('INSERT INTO downloads VALUES(?,?,?,?)', [hash(ticket), job.recording, job.id, Date.now() + 300000]);
  return c.json({ status: job.status, url: `/api/downloads/${ticket}` });
});
function serveMedia(c: Context, inline: boolean) {
  const ticket = db.query<{ recording: string; export_id: string | null }, [string, number]>('SELECT * FROM downloads WHERE token=? AND expires>?').get(hash(c.req.param('ticket') || ''), Date.now());
  if (!ticket) fail('Download link expired', 401);
  const rec = db.query<RecordingRow, [string]>('SELECT * FROM recordings WHERE id=?').get(ticket.recording)!;
  const extension = ticket.export_id ? 'mkv' : rec.kind === 'pcm' ? 'wav' : rec.mime.split('/')[1];
  c.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="take-${rec.take}-${rec.participant.slice(0, 8)}-${rec.kind}.${extension}"`);
  c.header('Content-Type', rec.kind === 'pcm' ? 'audio/wav' : ticket.export_id ? 'video/x-matroska' : rec.mime);
  let file: ReturnType<typeof Bun.file> | undefined;
  const chunks = ticket.export_id ? [] : db.query<ChunkRow, [string]>('SELECT * FROM chunks WHERE recording=? ORDER BY seq').all(rec.id);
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
app.get('/api/rooms/:room/manifest', c => {
  member(c, c.req.param('room'));
  const room = roomById(c.req.param('room'));
  const p = isAdmin(c) ? undefined : participant(c, room.id);
  const recordings = db.query<RecordingRow, [string]>('SELECT * FROM recordings WHERE room=? ORDER BY started').all(room.id).filter(r => !p || p.is_host || r.participant === p.id);
  const takes = db.query<{ take: number; started: number; stopped: number | null }, [string]>('SELECT take,started,stopped FROM takes WHERE room=? ORDER BY take').all(room.id);
  const participants = db.query('SELECT id,name,is_host FROM participants WHERE room=?').all(room.id);
  return c.json({ version: 2, generatedAt: Date.now(), room: { id: room.id, name: room.name, closed: !!roomSettings(room.id).closed }, participants, takes, timing: { unit: 'milliseconds', clock: 'estimated server epoch', alignment: 'approximate; client monotonic time mapped to server epoch', driftCorrection: false }, recordings: recordings.map(r => ({ ...r, offsetMs: r.started - (takes.find(t => t.take === r.take)?.started || r.started), durationMs: r.stopped === null ? null : r.stopped - r.started, audio: r.kind === 'pcm' ? { sampleRate: r.sample_rate, channels: 1, encoding: 'pcm_s16le', samples: db.query<{ bytes: number }, [string]>('SELECT COALESCE(SUM(size),0) bytes FROM chunks WHERE recording=?').get(r.id)!.bytes / 2 } : undefined, downloadEndpoint: `/api/rooms/${room.id}/recordings/${r.id}/download`, chunks: db.query('SELECT seq,size,checksum,object_key,uploaded FROM chunks WHERE recording=? ORDER BY seq').all(r.id) })) });
});
app.all('/api/*', c => c.json({ error: 'Not found' }, 404));
app.use('/app.js', serveStatic({ root: './dist' }));
app.use('/style.css', serveStatic({ root: './dist' }));
app.get('/sw.js', c => { c.header('Cache-Control', 'no-cache'); return serveStatic({ path: './dist/sw.js' })(c, async () => {}); });
app.use('/mic-meter-worklet.js', serveStatic({ root: './dist' }));
app.use('/pcm-worklet.js', serveStatic({ root: './dist' }));
app.get('/', serveStatic({ path: './dist/index.html' }));
app.get('/studio/:room/takes', serveStatic({ path: './dist/index.html' }));
app.get('/studio/:room', serveStatic({ path: './dist/index.html' }));
