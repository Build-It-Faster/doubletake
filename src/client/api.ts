import type { Identity } from './local';
import { bucketSession } from './bucket/session';
let hostToken: (() => Promise<string | null>) | undefined;
let tokenInFlight: Promise<string | null> | undefined;
export const setHostToken = (get: () => Promise<string | null>) => { hostToken = get; tokenInFlight = undefined; };
async function availableHostToken() {
  if (!hostToken) return null;
  if (!tokenInFlight) {
    const task = Promise.resolve().then(hostToken).catch(() => null);
    tokenInFlight = task;
    void task.finally(() => { if (tokenInFlight === task) tokenInFlight = undefined; });
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // Clerk downtime must not strand accountless uploads or room presence.
    return await Promise.race([tokenInFlight, new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 1000); })]);
  } finally { clearTimeout(timeout); }
}
export async function api<T = any>(path: string, options: { method?: string; body?: unknown; identity?: Identity } = {}): Promise<T> {
  const workspace = bucketSession();
  if (options.identity?.workspace && options.identity.workspace !== workspace?.id) throw new Error('Reconnect the recording’s bucket to resume its uploads.');
  if (workspace && (!options.identity || options.identity.workspace)) return workspace.request(path, options);
  return managedApi<T>(path, options);
}
export async function managedApi<T = any>(path: string, options: { method?: string; body?: unknown; identity?: Identity } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.identity) {
    headers['X-Participant-Token'] = options.identity.token;
    headers['X-Participant-Id'] = options.identity.participantId;
  }
  const token = await availableHostToken();
  if (token) headers.Authorization = `Bearer ${token}`;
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
