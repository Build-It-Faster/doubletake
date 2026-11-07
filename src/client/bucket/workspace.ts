import { z } from 'zod';
import { iceServersInput } from '../../shared/bucket-connection';
import { BucketObjects, connectionInput, delegate, digest, inviteInput, workspaceId, type BucketConnection, type BucketInvite } from './connection';
import type { Identity } from '../local';
import type { RoomRow, ParticipantRow, RecordingRow, ChunkRow, Presence } from '../../server/state';

type Source = RecordingRow & { chunks: ChunkRow[] };
type Profile = ParticipantRow & Presence;
const finite = z.number().finite();
const roomSchema = z.object({ id: z.uuid(), name: z.string().max(100), host_hash: z.string(), guest_hash: z.string(), created: finite, take: z.number().int().min(0), recording: z.number().int().min(0).max(1), started: finite.nullable(), closed: z.number().int().min(0).max(1), invite_expires: finite, takes: z.array(z.object({ take: z.number().int().positive(), started: finite, stopped: finite.nullable() })) });
const profileSchema = z.object({ id: z.uuid(), room: z.uuid(), name: z.string().max(60), token_hash: z.string().max(160), is_host: z.number().int().min(0).max(1), heartbeat: finite, ready: z.number().int().min(0).max(1), recording_take: z.number().int().positive().nullable(), detail: z.string().max(2048).transform(value => { try { const detail = JSON.parse(value); return detail && typeof detail === 'object' && !Array.isArray(detail) ? value : '{}'; } catch { return '{}'; } }) });
const chunkSchema = z.object({ recording: z.uuid(), seq: z.number().int().min(0).max(100000), size: z.number().int().min(1).max(8 * 1024 * 1024), checksum: z.string().regex(/^[a-f0-9]{64}$/), uploaded: z.number().int().min(0).max(1) });
const sourceSchema = z.object({ id: z.uuid(), room: z.uuid(), participant: z.uuid(), take: z.number().int().positive(), kind: z.enum(['av', 'pcm']), mime: z.enum(['video/webm', 'video/mp4', 'audio/webm', 'audio/mp4', 'audio/pcm']), sample_rate: z.number().int().min(8000).max(192000).nullable(), started: finite, stopped: finite.nullable(), expected: z.number().int().min(0).max(100001).nullable(), status: z.string().max(40), interrupted: z.number().int().min(0).max(1), chunks: z.array(chunkSchema).max(100001) });
const uuid = (s: string) => { if (!/^[a-f0-9-]{36}$/.test(s)) throw new Error('Invalid studio identifier.'); return s; };
export class BucketWorkspace {
  readonly id: string;
  readonly read: BucketObjects;
  readonly write: BucketObjects;
  readonly root: string;
  private constructor(readonly connection: BucketConnection | BucketInvite, readonly guest?: BucketInvite) {
    this.id = workspaceId(connection); this.root = `${connection.prefix.replace(/\/+$/, '')}/_studio/v1/`;
    this.read = new BucketObjects(connection, guest ? guest.read : connection as BucketConnection);
    this.write = new BucketObjects(connection, guest ? guest.write : connection as BucketConnection);
  }
  static async connect(input: unknown) {
    const connection = connectionInput.parse(input);
    connection.prefix = connection.prefix.replace(/^\/+|\/+$/g, '') || 'doubletake';
    const workspace = new BucketWorkspace(connection);
    // Both read and conditional write must work before establishing a session.
    const key = `${workspace.root}connection.json`, existing = await workspace.read.get(key);
    if (!existing) await workspace.write.put(key, { version: 1 }, null);
    else await workspace.write.put(key, existing.value, existing.etag);
    return workspace;
  }
  static invited(value: unknown) {
    const invite = inviteInput.parse(value);
    if (invite.expires < Date.now()) throw new Error('Bucket invitation expired. Ask the host for a fresh invitation.');
    return new BucketWorkspace(invite, invite);
  }
  roomRoot(room: string) { return `${this.root}rooms/${uuid(room)}/`; }
  private control(room: string) { return `${this.roomRoot(room)}public/control.json`; }
  private profile(room: string, participant: string) { return `${this.roomRoot(room)}public/participants/${uuid(participant)}/profile.json`; }
  private source(room: string, participant: string, recording: string) { return `${this.roomRoot(room)}sources/${uuid(participant)}/${uuid(recording)}/manifest.json`; }
  private assertSession(room?: string, participant?: string) {
    if (this.guest && (this.guest.expires < Date.now() || room !== this.guest.room || participant && participant !== this.guest.participant)) throw new Error('Reconnect with a fresh invitation for this studio.');
  }
  private host() { if (this.guest) throw new Error('Only the bucket owner can manage this studio.'); }
  private async required<T>(key: string, objects = this.read) { const result = await objects.get<T>(key); if (!result) throw new Error('Studio object not found.'); return result; }
  private async profiles(room: string) {
    const root = `${this.roomRoot(room)}public/participants/`;
    const keys = await this.read.list(root), rows: Profile[] = [];
    for (const key of keys) {
      const match = key.slice(root.length).match(/^([a-f0-9-]{36})\/profile\.json$/); if (!match) continue;
      const stored = await this.read.get(key); if (!stored) continue;
      const parsed = profileSchema.safeParse(stored.value);
      if (!parsed.success || parsed.data.id !== match[1] || parsed.data.room !== room) throw new Error('Invalid participant profile in bucket.');
      rows.push(parsed.data);
    }
    return rows;
  }
  private async sources(room: string) {
    const objects = this.guest ? this.write : this.read, root = `${this.roomRoot(room)}sources/`;
    const keys = await objects.list(root + (this.guest ? this.guest.participant + '/' : '')), rows: Source[] = [];
    for (const key of keys) {
      const match = key.slice(root.length).match(/^([a-f0-9-]{36})\/([a-f0-9-]{36})\/manifest\.json$/); if (!match) continue;
      const stored = await objects.get(key); if (!stored) continue;
      rows.push(this.validSource(stored.value, room, match[1], match[2]));
    }
    return rows;
  }
  private validSource(value: unknown, room: string, participant: string, recording: string): Source {
    const parsed = sourceSchema.safeParse(value);
    if (!parsed.success) throw new Error('Invalid source manifest in bucket.');
    const rec = parsed.data;
    if (rec.room !== room || rec.participant !== participant || rec.id !== recording || (rec.kind === 'pcm') !== (rec.mime === 'audio/pcm') || rec.kind === 'pcm' && !rec.sample_rate || new Set(rec.chunks.map(c => c.seq)).size !== rec.chunks.length || rec.chunks.some(c => c.recording !== recording)) throw new Error('Bucket source does not match its storage location.');
    const chunks = rec.chunks.map(c => {
      const object_key = `${this.roomRoot(room)}sources/${participant}/${recording}/chunks/${c.seq}-${c.checksum}`;
      return { ...c, object_key, upload_key: object_key };
    }).sort((a, b) => a.seq - b.seq);
    return { ...rec, chunks };
  }
  private status(rec: Source) {
    const uploaded = rec.chunks.filter(c => c.uploaded), complete = rec.expected !== null && rec.chunks.length === rec.expected && rec.chunks.every((c, i) => c.seq === i && c.uploaded);
    return { ...rec, status: rec.expected === 0 ? 'empty' : complete ? 'complete' : rec.expected === null ? 'recording' : 'uploading', uploaded: uploaded.length, bytes: uploaded.reduce((n, c) => n + c.size, 0) };
  }
  private async iceServers(room: string) {
    const fallback = [{ urls: 'stun:stun.cloudflare.com:3478' }];
    const key = `${this.roomRoot(room)}public/ice.json`;
    const existing = await this.read.get(key);
    const schema = z.object({ iceServers: iceServersInput, expires: z.number().finite() });
    const cached = schema.safeParse(existing?.value);
    if (cached.success && cached.data.expires > Date.now() + 300000) return cached.data.iceServers;
    const issuer = !this.guest && (this.connection as BucketConnection).turnIssuer;
    if (!issuer) return cached.success && cached.data.expires > Date.now() ? cached.data.iceServers : fallback;
    const response = await fetch(issuer.url, { method: 'POST', headers: { Authorization: `Bearer ${issuer.token}`, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15000), credentials: 'omit', cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw new Error('TURN issuer rejected the request. Check its URL, access token, and allowed origins.');
    const result = schema.parse(await response.json());
    if (result.expires <= Date.now() || result.expires > Date.now() + 86400000) throw new Error('Invalid TURN expiration.');
    await this.write.put(key, result, existing?.etag || null);
    return result.iceServers;
  }
  private async owned(room: string, identity: Identity | undefined, recording: string) {
    if (!identity || identity.workspace !== this.id || identity.room !== room) throw new Error('Enter this bucket studio first.');
    this.assertSession(room, identity.participantId);
    const stored = await this.required<unknown>(this.source(room, identity.participantId, recording), this.write);
    return { value: this.validSource(stored.value, room, identity.participantId, recording), etag: stored.etag };
  }
  async request(path: string, options: { method?: string; body?: unknown; identity?: Identity } = {}): Promise<any> {
    const body = options.body as any || {}, method = options.method || 'GET', identity = options.identity;
    if (path === '/rooms') {
      this.host();
      if (method === 'POST') {
        const name = String(body.name || '').trim(); if (!name || name.length > 100) throw new Error('Enter a session name.');
        const id = crypto.randomUUID();
        const room: RoomRow = { id, name, host_hash: '', guest_hash: '', created: Date.now(), take: 0, recording: 0, started: null, closed: 0, invite_expires: 0, takes: [] };
        await this.write.put(this.control(id), room, null);
        return { id, hostToken: 'bucket' };
      }
      const root = `${this.root}rooms/`, keys = await this.read.list(root), rooms: RoomRow[] = [];
      for (const key of keys) {
        const match = key.slice(root.length).match(/^([a-f0-9-]{36})\/public\/control\.json$/); if (!match) continue;
        const stored = await this.read.get(key); if (!stored) continue;
        const parsed = roomSchema.safeParse(stored.value);
        if (!parsed.success || parsed.data.id !== match[1]) throw new Error('Invalid studio manifest in bucket.');
        rooms.push(parsed.data);
      }
      return rooms.sort((a, b) => b.created - a.created);
    }
    const match = path.match(/^\/rooms\/([^/]+)(?:\/(.*))?$/);
    if (!match) throw new Error('Unsupported bucket operation.');
    const room = uuid(match[1]), action = match[2] || ''; this.assertSession(room);
    if (action === 'host-link') { this.host(); return { token: 'bucket' }; }
    if (action === 'invite') {
      this.host();
      const studio = (await this.required<RoomRow>(this.control(room))).value;
      if (studio.closed) throw new Error('Reopen the studio before inviting guests.');
      let relayWarning: string | undefined;
      try { await this.iceServers(room); } catch { relayWarning = 'TURN relay is unavailable. Guests can still join and record locally.'; }
      const connection = this.connection as BucketConnection, participant = crypto.randomUUID(), expires = Date.now() + 86400000;
      const root = this.roomRoot(room);
      const read = await delegate(connection, [root + 'public/'], ['GetObject', 'HeadObject', 'ListObjectsV2'], expires);
      const write = await delegate(connection, [root + `public/participants/${participant}/`, root + `sources/${participant}/`], ['GetObject', 'HeadObject', 'PutObject', 'ListObjectsV2'], expires);
      const invite: BucketInvite = { version: 1, accountId: connection.accountId, bucket: connection.bucket, prefix: connection.prefix, room, participant, expires, read, write };
      return { bucketInvite: btoa(JSON.stringify(invite)), relayWarning };
    }
    const control = await this.required<RoomRow>(this.control(room));
    if (action === 'join') {
      if (control.value.closed) throw new Error('Studio is closed. Saved uploads can still finish.');
      const name = String(body.name || '').trim(); if (!name || name.length > 60) throw new Error('Enter your name.');
      const participantId = this.guest?.participant || (body.resume?.participantId ? uuid(body.resume.participantId) : crypto.randomUUID());
      const key = this.profile(room, participantId), previous = await this.write.get<Profile>(key);
      const active = (await this.profiles(room)).filter(p => p.id !== participantId && p.heartbeat > Date.now() - 15000);
      if (active.length >= 4) throw new Error('This studio supports four active participants.');
      await this.write.put(key, { id: participantId, room, name, token_hash: '', is_host: +!this.guest, heartbeat: Date.now(), ready: 0, recording_take: null, detail: '{}' }, previous?.etag || null);
      return { participantId, token: 'bucket-session', isHost: !this.guest, name, roomName: control.value.name, callProvider: 'bucket' };
    }
    if (action === 'closed' || action === 'control') {
      this.host(); const next = structuredClone(control.value);
      if (action === 'closed') { if (next.recording) throw new Error('Stop recording first.'); next.closed = +!!body.closed; }
      else if (body.action === 'start') {
        if (next.closed || next.recording) throw new Error('Studio is closed or already recording.');
        const active = (await this.profiles(room)).filter(p => p.heartbeat > Date.now() - 15000);
        if (!active.length || active.some(p => !p.ready)) throw new Error('Wait until all connected participants are ready.');
        next.take++; next.recording = 1; next.started = Date.now() + 2000;
        next.takes.push({ take: next.take, started: next.started, stopped: null });
      } else if (body.action === 'stop') { next.recording = 0; next.takes = next.takes.map(t => t.take === next.take ? { ...t, stopped: t.stopped ?? Date.now() } : t); }
      else throw new Error('Invalid recording action.');
      await this.write.put(this.control(room), next, control.etag); return { ok: true };
    }
    if (!action || action === 'manifest') {
      const participants = await this.profiles(room), sources = (await this.sources(room)).map(r => ({ ...this.status(r), name: participants.find(p => p.id === r.participant)?.name }));
      return action ? { version: 3, room: control.value, participants, takes: control.value.takes, recordings: sources, timing: { clock: 'device epoch; synchronize device clocks before capture' } } : { ...control.value, canManage: !this.guest, takes: [...control.value.takes].reverse(), participants, recordings: sources };
    }
    if (!identity || identity.workspace !== this.id || identity.room !== room) throw new Error('Enter this bucket studio first.');
    this.assertSession(room, identity.participantId);
    if (action === 'heartbeat' || action === 'leave') {
      const key = this.profile(room, identity.participantId), previous = await this.required<Profile>(key, this.write);
      await this.write.put(key, { ...previous.value, heartbeat: action === 'leave' ? 0 : Date.now(), ready: +!!body.ready, recording_take: body.recordingTake ?? null, detail: JSON.stringify(body.detail || {}) }, previous.etag);
      return { ok: true, now: Date.now() };
    }
    if (action === 'call') { if (control.value.closed) throw new Error('Studio is closed.'); return { provider: 'bucket', iceServers: await this.iceServers(room) }; }
    if (action === 'recordings') {
      uuid(body.id);
      if (!['av', 'pcm'].includes(body.kind) || !['video/webm', 'video/mp4', 'audio/webm', 'audio/mp4', 'audio/pcm'].includes(body.mime) || (body.kind === 'pcm') !== (body.mime === 'audio/pcm') || !Number.isInteger(body.take) || body.take < 1 || body.take > control.value.take || !Number.isFinite(body.started) || body.kind === 'pcm' && (!Number.isInteger(body.sampleRate) || body.sampleRate < 8000 || body.sampleRate > 192000)) throw new Error('Invalid recording metadata.');
      const key = this.source(room, identity.participantId, body.id), existing = await this.write.get<Source>(key);
      if (existing) { const r = existing.value; if (r.take !== body.take || r.kind !== body.kind || r.mime !== body.mime || r.started !== body.started || r.sample_rate !== (body.sampleRate || null)) throw new Error('Recording metadata conflicts.'); return { id: r.id }; }
      const source: Source = { id: body.id, room, participant: identity.participantId, take: body.take, kind: body.kind, mime: body.mime, sample_rate: body.sampleRate || null, started: body.started, stopped: null, expected: null, status: 'recording', interrupted: 0, chunks: [] };
      await this.write.put(key, source, null); return { id: source.id };
    }
    const recMatch = action.match(/^recordings\/([^/]+)\/(chunks(?:\/(\d+)\/(confirm))?|finish|download)$/);
    if (!recMatch) throw new Error('Unsupported bucket studio operation.');
    const recording = uuid(recMatch[1]);
    if (recMatch[2] === 'download') {
      const rec = (await this.sources(room)).find(r => r.id === recording);
      if (!rec || this.status(rec).status !== 'complete') throw new Error('Wait for the recording to finish uploading.');
      const { wavHeader } = await import('../download');
      const parts: BlobPart[] = rec.kind === 'pcm' ? [wavHeader(rec.chunks.reduce((n, c) => n + c.size, 0), rec.sample_rate!)] : [];
      const objects = this.guest ? this.write : this.read;
      for (const chunk of rec.chunks) {
        const response = await objects.request(chunk.object_key); objects.check(response);
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength !== chunk.size || await digest(bytes) !== chunk.checksum) throw new Error('Bucket recording failed checksum verification.');
        parts.push(bytes);
      }
      return { url: URL.createObjectURL(new Blob(parts, { type: rec.kind === 'pcm' ? 'audio/wav' : rec.mime })) };
    }
    const current = await this.owned(room, identity, recording), rec = current.value, key = this.source(room, identity.participantId, recording);
    if (recMatch[2] === 'chunks') {
      if (!Number.isInteger(body.seq) || body.seq < 0 || body.seq > 100000 || !Number.isInteger(body.size) || body.size < 1 || body.size > 8 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(body.checksum) || rec.kind === 'pcm' && body.size % 2 || rec.expected !== null && body.seq >= rec.expected) throw new Error('Invalid chunk.');
      let chunk = rec.chunks.find(c => c.seq === body.seq);
      if (chunk && (chunk.checksum !== body.checksum || chunk.size !== body.size)) throw new Error('Chunk conflicts with registered bytes.');
      if (chunk?.uploaded) return { uploaded: true };
      if (!chunk) {
        const object_key = `${this.roomRoot(room)}sources/${identity.participantId}/${recording}/chunks/${body.seq}-${body.checksum}`;
        chunk = { recording, seq: body.seq, size: body.size, checksum: body.checksum, object_key, upload_key: object_key, uploaded: 0 };
        rec.chunks.push(chunk); rec.chunks.sort((a, b) => a.seq - b.seq); await this.write.put(key, rec, current.etag);
      }
      const existing = await this.write.request(chunk.object_key, { method: 'HEAD' });
      if (existing.ok && Number(existing.headers.get('Content-Length')) === chunk.size && existing.headers.get('x-amz-meta-sha256') === chunk.checksum) return { uploaded: false, alreadyPresent: true };
      if (existing.status !== 404) this.write.check(existing);
      return { uploaded: false, ...await this.write.signedPut(chunk.object_key, chunk.checksum) };
    }
    if (recMatch[4] === 'confirm') {
      const chunk = rec.chunks.find(c => c.seq === Number(recMatch[3])); if (!chunk) throw new Error('Register the chunk first.');
      const response = await this.write.request(chunk.object_key); this.write.check(response);
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== chunk.size || await digest(bytes) !== chunk.checksum) throw new Error('Upload does not match registered bytes.');
      if (!chunk.uploaded) { chunk.uploaded = 1; await this.write.put(key, rec, current.etag); }
      return { ok: true };
    }
    if (recMatch[2] === 'finish') {
      if (!Number.isInteger(body.expected) || body.expected < 0 || body.expected > 100001 || !Number.isFinite(body.stopped) || body.stopped < rec.started || rec.chunks.some(c => c.seq >= body.expected)) throw new Error('Invalid final recording manifest.');
      if (rec.expected !== null && (rec.expected !== body.expected || rec.stopped !== body.stopped || !!rec.interrupted !== !!body.interrupted)) throw new Error('Final recording manifest cannot change.');
      if (rec.expected === null) await this.write.put(key, { ...rec, expected: body.expected, stopped: body.stopped, interrupted: +!!body.interrupted }, current.etag);
      return { ok: true };
    }
    throw new Error('Unsupported recording operation.');
  }
}
