import type { LocalRecording } from './local';
export type ServerRecording = { id: string; participant: string; name: string; take: number; kind: string; mime: string; started: number; stopped: number | null; expected: number | null; status: string; interrupted: number; bytes: number; uploaded: number };
export type TakeAsset = { id: string; participant: string; name: string; take: number; kind: string; mime: string; started: number; stopped: number | null; status: string; interrupted: boolean; bytes: number; uploadedBytes: number; local?: LocalRecording; server?: ServerRecording };
export function takeAssets(server: ServerRecording[], local: LocalRecording[]): TakeAsset[] {
  const assets = new Map<string, TakeAsset>();
  for (const r of server) assets.set(r.id, { ...r, interrupted: !!r.interrupted, uploadedBytes: r.bytes, server: r });
  for (const r of local) {
    const current = assets.get(r.id);
    assets.set(r.id, { id: r.id, participant: r.identity.participantId, name: r.identity.name, take: r.take, kind: r.kind, mime: r.mime, started: r.started, stopped: r.stopped, status: current?.status === 'complete' ? 'complete' : r.stopped === null ? 'recording' : r.synced ? r.expected ? 'complete' : 'empty' : 'uploading', interrupted: r.interrupted || !!current?.interrupted, bytes: r.bytes, uploadedBytes: Math.min(r.bytes, Math.max(r.uploadedBytes || 0, current?.uploadedBytes || 0)), local: r, server: current?.server });
  }
  return [...assets.values()].sort((a, b) => b.take - a.take || a.name.localeCompare(b.name) || a.started - b.started || a.kind.localeCompare(b.kind));
}
export function assetState(asset: TakeAsset) {
  if (asset.status === 'empty') return 'No media saved';
  if (asset.status === 'complete') return asset.interrupted ? 'Uploaded · interrupted' : 'Uploaded';
  if (asset.local?.stopped === null) return 'Recording locally';
  if (asset.local?.bytes) return `${Math.floor(asset.uploadedBytes / asset.bytes * 100)}% uploaded`;
  return asset.status === 'recording' ? 'Awaiting participant' : 'Awaiting upload';
}
