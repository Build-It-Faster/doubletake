import { Schema } from 'effect';

// Only presentation data crosses the Foldkit boundary. Credentials, invite URLs,
// MediaStreams, recordings' identities and blobs belong to the private driver.
const Session = Schema.Struct({ id: Schema.String, name: Schema.String, take: Schema.Number, recording: Schema.Boolean, status: Schema.String });
const Device = Schema.Struct({ id: Schema.String, name: Schema.String, kind: Schema.String });
const Person = Schema.Struct({ id: Schema.String, name: Schema.String, host: Schema.Boolean, status: Schema.String, error: Schema.String });
const Asset = Schema.Struct({ id: Schema.String, participant: Schema.String, name: Schema.String, take: Schema.Number, kind: Schema.String, status: Schema.String, detail: Schema.String, local: Schema.Boolean, cloud: Schema.Boolean });
const Saved = Schema.Struct({ id: Schema.String, title: Schema.String, kind: Schema.String, detail: Schema.String, percent: Schema.Number, playable: Schema.Boolean, synced: Schema.Boolean });
export const Snapshot = Schema.Struct({
  screen: Schema.Literals(['home', 'studio']), view: Schema.Literals(['studio', 'takes']),
  connected: Schema.Boolean, host: Schema.Boolean, bucket: Schema.String,
  prefix: Schema.String, resumeStudio: Schema.Boolean, deviceOpen: Schema.Boolean, devicesReady: Schema.Boolean,
  sessionsState: Schema.Literals(['idle', 'loading', 'ready', 'error']), sessionError: Schema.String,
  roomName: Schema.String, joined: Schema.Boolean, canManage: Schema.Boolean, closed: Schema.Boolean,
  recording: Schema.Boolean, roomRecording: Schema.Boolean, canRecord: Schema.Boolean, take: Schema.Number,
  call: Schema.String, callLive: Schema.Boolean, muted: Schema.Boolean, cameraOff: Schema.Boolean,
  notice: Schema.String, goodNotice: Schema.Boolean, timer: Schema.String, busy: Schema.Array(Schema.String),
  sessions: Schema.Array(Session), devices: Schema.Array(Device), people: Schema.Array(Person),
  assets: Schema.Array(Asset), saved: Schema.Array(Saved), takes: Schema.Array(Schema.Number),
  paused: Schema.Boolean, percent: Schema.Number, pending: Schema.Number, total: Schema.Number,
  deviceStatus: Schema.String, uploadStatus: Schema.String, storage: Schema.String, free: Schema.String,
  reviewMessage: Schema.String,
});
export type Snapshot = typeof Snapshot.Type;
export const initialSnapshot: Snapshot = {
  screen: 'home', view: 'studio', connected: false, host: false, bucket: '', roomName: 'Session', joined: false,
  prefix: '', resumeStudio: false, deviceOpen: false, devicesReady: false, sessionsState: 'idle', sessionError: '',
  canManage: false, closed: false, recording: false, roomRecording: false, canRecord: false, take: 0,
  call: 'NOT CONNECTED', callLive: false, muted: false, cameraOff: false, notice: '', goodNotice: false, timer: '00:00', busy: [],
  sessions: [], devices: [], people: [], assets: [], saved: [], takes: [], paused: false, percent: 0, pending: 0, total: 0,
  deviceStatus: 'This device is ready', uploadStatus: 'Saved locally before uploading.', storage: 'Checking local storage…', free: 'Unknown', reviewMessage: '',
};
export const Action = Schema.Literals(['connect', 'file', 'paste', 'disconnect', 'create', 'home', 'open', 'review-open', 'refresh-sessions', 'device', 'studio', 'takes', 'preview', 'devices', 'join', 'invite', 'closed', 'record', 'stop', 'mute', 'camera', 'reconnect', 'leave', 'pause', 'retry', 'dismiss', 'manifest', 'play', 'local-play', 'cloud-play', 'save', 'download', 'forget']);
export type Action = typeof Action.Type;
export const size = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`;
