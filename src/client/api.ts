import type { Identity } from './local';
export async function api<T = any>(path: string, options: { method?: string; body?: unknown; identity?: Identity } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.identity) {
    headers.Authorization = `Bearer ${options.identity.token}`;
    headers['X-Participant-Id'] = options.identity.participantId;
  }
  const response = await fetch(`/api${path}`, { method: options.method || 'GET', headers, body: options.body === undefined ? undefined : JSON.stringify(options.body), signal: AbortSignal.timeout(20000) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data as T;
}
export const roomPath = (identity: Identity) => `/rooms/${identity.room}`;
export async function clockOffset() {
  let best = { rtt: Infinity, offset: 0 };
  for (let i = 0; i < 5; i++) {
    const start = performance.timeOrigin + performance.now();
    const { now } = await api<{ now: number }>('/time');
    const end = performance.timeOrigin + performance.now();
    if (end - start < best.rtt) best = { rtt: end - start, offset: now - (start + end) / 2 };
  }
  return best.offset;
}
