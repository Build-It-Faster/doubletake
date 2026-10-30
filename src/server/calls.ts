import { AccessToken } from 'livekit-server-sdk';
import { config } from './config';
import { db, type ParticipantRow, type RoomRow } from './db';

type Fetcher = typeof fetch;
const pending = new Map<string, Promise<unknown>>();
async function exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
  while (pending.has(key)) await pending.get(key)?.catch(() => {});
  const task = action(); pending.set(key, task);
  try { return await task; } finally { pending.delete(key); }
}
export function callConfigured() {
  return config.callProvider === 'none' || (config.callProvider === 'livekit' ? !!(config.livekitKey && config.livekitSecret && config.livekitUrl) : config.callProvider === 'realtimekit' && !!(config.cloudflareAccount && config.cloudflareApp && config.cloudflareToken && config.cloudflarePreset));
}
export async function callCredentials(room: RoomRow, participant: ParticipantRow, fetcher: Fetcher = fetch) {
  if (!callConfigured()) throw new Error('Call provider is not configured');
  if (config.callProvider === 'none') return { provider: 'none' as const };
  if (config.callProvider === 'livekit') {
    const jwt = new AccessToken(config.livekitKey, config.livekitSecret, { identity: participant.id, name: participant.name, ttl: '6h' });
    jwt.addGrant({ roomJoin: true, room: room.id, canPublish: true, canSubscribe: true });
    return { provider: 'livekit' as const, url: config.livekitUrl, token: await jwt.toJwt() };
  }
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(config.cloudflareAccount)}/realtime/kit/${encodeURIComponent(config.cloudflareApp)}`;
  async function request(path: string, body: unknown): Promise<any> {
    const response = await fetcher(`${base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${config.cloudflareToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error('RealtimeKit API request failed');
    const result = await response.json() as any;
    if (result.success === false || !result.data) throw new Error('Invalid RealtimeKit response');
    return result.data;
  }
  const meetingId = await exclusive(`room:${room.id}`, async () => {
    const existing = db.query<{ external_id: string }, [string]>("SELECT external_id FROM call_meetings WHERE room=? AND provider='realtimekit'").get(room.id);
    if (existing) return existing.external_id;
    const meeting = await request('/meetings', { title: room.name, record_on_start: false, live_stream_on_start: false });
    if (typeof meeting.id !== 'string') throw new Error('Missing RealtimeKit meeting ID');
    db.run("INSERT INTO call_meetings VALUES(?,'realtimekit',?)", [room.id, meeting.id]);
    return meeting.id as string;
  });
  return exclusive(`participant:${participant.id}`, async () => {
    const saved = db.query<{ external_id: string; token: string; expires: number }, [string]>('SELECT * FROM call_participants WHERE participant=?').get(participant.id);
    if (saved && saved.expires > Date.now() + 300000) return { provider: 'realtimekit' as const, token: saved.token };
    const expires = Date.now() + 86400000;
    const validity = { expires_on: new Date(expires).toISOString() };
    const result = saved ? await request(`/meetings/${encodeURIComponent(meetingId)}/participants/${encodeURIComponent(saved.external_id)}/token`, validity) : await request(`/meetings/${encodeURIComponent(meetingId)}/participants`, { name: participant.name, preset_name: config.cloudflarePreset, custom_participant_id: participant.id, token: validity });
    if (typeof result.token !== 'string' || (!saved && typeof result.id !== 'string')) throw new Error('Missing RealtimeKit participant token');
    db.run('INSERT OR REPLACE INTO call_participants VALUES(?,?,?,?)', [participant.id, saved?.external_id || result.id, result.token, expires]);
    return { provider: 'realtimekit' as const, token: result.token };
  });
}
