import * as Button from '@foldkit/ui/button';
import { Option } from 'effect';
import type { Attribute, Html, HtmlBuilder } from 'foldkit/html';
import { Message } from './studio-message';
import { size, type Action, type Snapshot } from './studio-model';

type H = HtmlBuilder<Message>;
const requested = (action: Action, id = '') => Message.RequestedAction({ action, id });
function button(h: H, m: Snapshot, label: string, action: Action, options: { id?: string; target?: string; variant?: string; disabled?: boolean; attrs?: Attribute<Message>[]; submit?: boolean } = {}) {
  const variant = options.variant ?? 'secondary';
  return Button.view({ onClick: options.submit ? undefined : requested(action, options.target), isDisabled: !!options.disabled || m.busy.includes(action), type: options.submit ? 'submit' : 'button',
    toView: attrs => h.button([...attrs.button, h.Class(variant), h.Disabled(!!options.disabled || m.busy.includes(action)), h.DataAttribute('slot', 'button'), h.DataAttribute('variant', variant), ...(options.id ? [h.Id(options.id)] : []), ...(options.attrs || [])], [label]),
  }, h);
}
const hint = (h: H, text: string, id?: string) => h.p([h.Class('hint'), ...(id ? [h.Id(id)] : [])], [text]);
const head = (h: H, title: string, other: (Html | string)[] = []) => h.div([h.Class('section-head')], [h.h2([], [title]), ...other]);
const hide = (h: H, value: boolean): Attribute<Message>[] => value ? [h.Attribute('hidden', '')] : [];
function field(h: H, id: string, label: string, attrs: Attribute<Message>[] = []) {
  return h.div([], [h.label([h.For(id)], [label]), h.input([h.Id(id), h.DataAttribute('slot', 'input'), ...attrs])]);
}

function home(m: Snapshot, h: H) {
  return h.main([h.Id('home'), ...hide(h, m.screen !== 'home')], [
    h.div([h.Class('page-heading')], [h.h1([], ['Your studio, your bucket']), m.connected ? button(h, m, 'Disconnect bucket', 'disconnect', { id: 'logout', variant: 'text-button' }) : null]),
    h.section([h.Class('connection-panel panel')], [
      head(h, 'Log in with a bucket', [h.span([h.Id('bucket-status'), h.Class('hint')], [m.connected ? `Connected: ${m.bucket}` : 'Credentials stay in memory'])]),
      hint(h, 'Record locally and sync directly to your R2 bucket. No account required. Reconnect after reloading this page.'),
      h.label([h.For('bucket-file')], ['Load your OpenTofu connection JSON']),
      h.input([h.Id('bucket-file'), h.Type('file'), h.Attribute('accept', 'application/json,.json'), h.OnChange(() => requested('file'))]),
      hint(h, 'Or enter connection details below. Use the R2 S3 keys exported by OpenTofu, not an account API token. Keys stay in this tab’s memory.'),
      h.form([h.Id('bucket-form'), h.Attribute('autocomplete', 'off'), h.OnSubmit(requested('connect'))], [
        h.div([h.Class('bucket-fields')], [
          field(h, 'bucket-account', 'Cloudflare account ID', [h.Required(true), h.Attribute('pattern', '[a-f0-9]{32}'), h.Attribute('spellcheck', 'false')]),
          field(h, 'bucket-name', 'R2 bucket', [h.Required(true), h.Attribute('spellcheck', 'false')]),
          field(h, 'bucket-prefix', 'Studio folder', [h.Required(true), h.Attribute('value', 'doubletake'), h.Attribute('spellcheck', 'false')]),
          field(h, 'bucket-access', 'Access key ID', [h.Type('password'), h.Required(true), h.Attribute('autocomplete', 'off')]),
          field(h, 'bucket-secret', 'Secret access key', [h.Type('password'), h.Required(true), h.Attribute('autocomplete', 'off')]),
          field(h, 'bucket-token', 'Session token (optional)', [h.Type('password'), h.Attribute('autocomplete', 'off')]),
        ]),
        h.details([], [h.summary([], ['Optional TURN relay']), h.div([h.Class('bucket-fields')], [
          field(h, 'turn-issuer', 'Your TURN issuer URL', [h.Type('url'), h.Placeholder('https://your-issuer.workers.dev/ice')]),
          field(h, 'turn-token', 'Issuer access token', [h.Type('password'), h.Attribute('autocomplete', 'off')]),
        ]), hint(h, 'Deploy the included OpenTofu starter in your Cloudflare account. Leave blank for STUN-only calls. Use the issuer token, not a Cloudflare account API token.')]),
        button(h, m, 'Connect R2 bucket', 'connect', { submit: true, variant: 'primary' }),
      ]),
      h.details([], [h.summary([], ['Bucket permissions and CORS']), hint(h, 'Use a bucket-scoped R2 Object Read & Write key. Allow this app’s origin with GET, HEAD, PUT; allow headers *; expose ETag, Content-Length, x-amz-meta-sha256. Keep the bucket private.'), h.a([h.Href('https://developers.cloudflare.com/r2/buckets/cors/'), h.Attribute('target', '_blank'), h.Attribute('rel', 'noreferrer')], ['R2 CORS instructions'])]),
    ]),
    h.form([h.Id('create-form'), h.Class('new-session'), ...hide(h, !m.host), h.OnSubmit(requested('create'))], [h.label([h.For('room-name')], ['Session name']), h.div([h.Class('input-row')], [h.input([h.Id('room-name'), h.Attribute('maxlength', '100'), h.Required(true), h.Placeholder('Name your next session')]), button(h, m, 'Create session', 'create', { submit: true, variant: 'primary' })])]),
    h.section([h.Id('session-index'), h.Class('session-index'), ...hide(h, !m.host)], [head(h, `Your sessions ${m.sessions.length}`), h.div([h.Id('room-list'), h.Class('room-list')], m.sessions.length ? m.sessions.map(r => h.keyed('article')(r.id, [h.Class('room-row')], [
      h.div([h.Class('room-info')], [h.h3([], [r.name]), hint(h, `${r.take} takes`)]), h.span([h.Class(`session-state${r.recording ? ' recording' : ''}`)], [r.recording ? 'Recording' : 'Ready']), button(h, m, 'Open studio', 'open', { target: r.id, attrs: [h.Attribute('aria-label', `Open studio: ${r.name}`)] }),
    ])) : [hint(h, 'No sessions yet. Create one above to start recording.')])]),
  ]);
}

// Stable native media islands: drivers own srcObject, meters and transient
// playback content. Their DOM nodes survive every Foldkit update.
function gain(h: H, compact = false) {
  return h.div([h.Class('gain-panel preflight-gain')], [
    h.div([h.Class('flex items-center justify-between gap-3')], [h.span([h.Class('section-label')], ['MIC GAIN CHECK']), h.button([h.Type('button'), h.Class('text-button'), h.DataAttribute('mic-reset', '')], ['Reset peaks'])]),
    h.details([h.Id(compact ? 'studio-gain-details' : 'preflight-gain-details'), h.Class('gain-analysis')], [h.summary([], ['Detailed mic levels']),
      h.div([h.Class('gain-metrics')], [['Current peak', 'current', '—', 'dBFS'], ['10s maximum', 'loudest', '—', 'dBFS'], ['Ceiling hits', 'hits', '0', '50 ms windows']].map(([label, key, value, unit]) => h.div([], [h.span([], [label!]), h.strong([h.DataAttribute(`mic-${key}`, '')], [value!]), h.small([], [unit!])]))),
      h.canvas([h.DataAttribute('mic-chart', ''), h.Attribute('aria-label', 'Ten second microphone peak and RMS level history')], []),
    ]),
    h.div([h.Class('gain-advice')], [h.strong([h.DataAttribute('mic-advice', ''), h.DataAttribute('tone', 'idle')], ['Check your microphone before recording.']), h.span([h.DataAttribute('mic-detail', '')], ['Aim for loudest peaks between −12 and −6 dBFS.'])]),
    h.p([h.Class('tiny')], ['Adjust microphone or interface input gain, not speaker volume. This meter observes your input.']),
  ]);
}
function greenroom(m: Snapshot, h: H) {
  return h.section([h.Id('greenroom'), h.Class('panel'), ...hide(h, m.joined)], [h.h2([], ['Ready to join?']), hint(h, 'Choose your devices and check your signal. Headphones recommended.'),
    h.form([h.Id('join-form'), h.OnSubmit(requested('join'))], [
      h.div([h.Class('join-fields')], [field(h, 'display-name', 'Your name', [h.Attribute('maxlength', '60'), h.Required(true), h.Placeholder('What should we call you?')]),
        ...(['camera', 'microphone'] as const).map(kind => h.div([], [h.label([h.For(kind)], [kind === 'camera' ? 'Camera' : 'Microphone']),
          h.select([h.Id(kind), h.OnChange(() => requested('devices'))], [h.option([h.Value('')], [`Default ${kind}`]), ...(kind === 'camera' ? [h.option([h.Value('none')], ['Audio only'])] : []),
            ...m.devices.filter(d => d.kind === (kind === 'camera' ? 'videoinput' : 'audioinput')).map(d => h.keyed('option')(d.id, [h.Value(d.id)], [d.name])),
          ]),
        ])),
      ]),
      h.div([h.Class('preflight')], [h.div([h.Class('space-y-4')], [
        h.div([h.Class('preview-frame')], [h.video([h.Id('preview-video'), h.Attribute('autoplay', ''), h.Attribute('playsinline', ''), h.Muted(true)], []), h.span([h.Id('preview-label')], ['Your camera preview appears here.'])]),
        h.div([h.Class('flex items-center gap-4')], [button(h, m, 'Check camera & microphone', 'preview', { id: 'preview' }), h.meter([h.Id('mic-meter'), h.Attribute('min', '0'), h.Attribute('max', '1'), h.Attribute('value', '0'), h.Attribute('aria-label', 'Microphone level')], [])]),
        hint(h, m.storage, 'storage-detail'),
      ]), gain(h)]),
      h.div([h.Class('join-footer')], [hint(h, 'Entering lets your host record your selected camera and microphone. Keep this tab open during capture and upload.'), button(h, m, 'Enter studio', 'join', { submit: true, id: 'join-button', variant: 'primary' })]),
    ]),
  ]);
}
function track(m: Snapshot, h: H, asset: Snapshot['assets'][number]) {
  const action = (label: string, name: Action) => button(h, m, label, name, { target: asset.id, variant: 'text-button' });
  return h.keyed('div')(asset.id, [h.Class('track-row')], [
    h.span([h.Class('track-type')], [asset.kind]),
    h.div([h.Class('track-info')], [h.strong([], [asset.kind === 'WAV' ? 'Original microphone' : 'Original camera & audio']), h.small([], [asset.detail])]),
    h.span([h.Class('track-status')], [asset.status]),
    h.div([h.Class('track-actions')], [
      asset.local || asset.cloud ? button(h, m, `Play ${asset.kind}`, 'play', { target: asset.id }) : null,
      asset.local || asset.cloud ? h.details([h.Class('asset-options')], [h.summary([], ['More']), h.div([], [
        ...(asset.local ? [action('Play local copy', 'local-play'), action('Save local copy', 'save')] : []),
        ...(asset.cloud ? [action('Play uploaded original', 'cloud-play'), action('Download original', 'download')] : []),
      ])]) : null,
    ]),
  ]);
}
function takes(m: Snapshot, h: H) {
  const groups = m.takes.map(take => {
    const assets = m.assets.filter(asset => asset.take === take);
    return h.keyed('article')(take, [h.Class('take-group'), h.DataAttribute('take', String(take))], [
      h.header([h.Class('take-heading')], [h.h3([], [`Take ${take}`]), h.span([h.Class('session-state')], [m.roomRecording && m.take === take ? 'Recording' : 'Original tracks'])]),
      ...[...new Set(assets.map(asset => asset.participant))].map(participant => {
        const sources = assets.filter(asset => asset.participant === participant);
        return h.keyed('section')(participant, [h.Class('take-person'), h.DataAttribute('person', participant)], [h.h4([], [sources[0]!.name]), ...sources.map(asset => track(m, h, asset))]);
      }),
      !assets.length ? hint(h, 'Waiting for participant recordings to arrive.') : null,
    ]);
  });
  return h.section([h.Id('takes-screen'), h.Attribute('role', 'tabpanel'), h.Attribute('aria-labelledby', 'view-takes'), ...hide(h, m.view !== 'takes')], [
    head(h, 'Takes'), hint(h, m.reviewMessage, 'takes-message'),
    h.div([h.Id('tracks'), h.Class('takes-list')], groups.length ? groups : [h.div([h.Class('empty-state')], [h.h3([], ['No takes yet']), hint(h, 'Record in the studio. Your takes will appear here.'), button(h, m, 'Go to studio', 'studio')])]),
  ]);
}
function studio(m: Snapshot, h: H) {
  return h.main([h.Id('studio'), ...hide(h, m.screen !== 'studio')], [
    h.div([h.Class('studio-heading')], [h.h1([h.Id('studio-name')], [m.roomName]), h.div([h.Class('studio-actions')], [
      h.span([h.Id('call-state'), h.Class(`pill${m.callLive ? ' live' : ''}`), ...hide(h, !m.joined)], [m.call]),
      m.joined && m.canManage ? button(h, m, 'Copy guest invite', 'invite', { id: 'invite' }) : null,
      h.details([h.Class('session-menu')], [h.summary([], ['Session options']), h.div([], [button(h, m, 'Download timing manifest', 'manifest', { id: 'manifest', variant: 'text-button' }), m.joined && m.canManage ? button(h, m, m.closed ? 'Reopen studio' : 'Close studio', 'closed', { id: 'close-studio', variant: 'text-button' }) : null])]),
    ])]),
    h.nav([h.Class('session-tabs'), h.Attribute('role', 'tablist'), h.Attribute('aria-label', 'Session views'), h.OnKeyDownPreventDefault(key => ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key) ? Option.some(Message.PressedTabKey({ key })) : Option.none())],
      (['studio', 'takes'] as const).map(view => button(h, m, view === 'studio' ? 'Studio' : `Takes ${m.takes.length || ''}`, view, { id: `view-${view}`, variant: '', attrs: [h.Attribute('role', 'tab'), h.Attribute('aria-selected', String(m.view === view)), h.Attribute('aria-controls', `${view}-screen`), h.Tabindex(m.view === view ? 0 : -1)] }))),
    h.section([h.Id('studio-screen'), h.Attribute('role', 'tabpanel'), h.Attribute('aria-labelledby', 'view-studio'), ...hide(h, m.view !== 'studio')], [greenroom(m, h),
      h.div([h.Id('in-studio'), ...hide(h, !m.joined)], [h.div([h.Class('studio-layout')], [
        h.section([h.Class('stage')], [h.div([h.Id('videos'), h.Class(`video-grid${m.recording ? ' recording-ring' : ''}`)], []),
          h.div([h.Class('stage-controls')], [h.div([h.Class('flex flex-wrap gap-2')], [button(h, m, m.muted ? 'Unmute everywhere' : 'Mute everywhere', 'mute', { id: 'mic-toggle' }), h.meter([h.Id('studio-mic-meter'), h.Attribute('min', '0'), h.Attribute('max', '1'), h.Attribute('aria-label', 'Live microphone level')], []), button(h, m, m.cameraOff ? 'Camera on' : 'Camera off', 'camera', { id: 'camera-toggle' }), !m.callLive ? button(h, m, 'Reconnect call', 'reconnect', { id: 'reconnect' }) : null]), button(h, m, 'Leave studio', 'leave', { id: 'leave', variant: 'text-button' })]),
        ]),
        h.aside([h.Class('panel recorder-panel')], [h.div([h.Class('recorder-main')], [
          h.div([h.Id('record-state'), h.Class(`record-state${m.recording ? ' active' : ''}`)], [h.i([], []), h.span([], [m.recording ? 'Recording on this device' : m.roomRecording ? 'Local recorder stopped' : 'Ready when you are'])]),
          h.div([h.Id('timer'), h.Class('timer')], [m.timer]), hint(h, m.take ? `Take ${m.take} · ${m.recording ? 'capturing original tracks' : 'ready for another take'}` : 'Your next good take starts here.', 'take-label'),
          m.canManage ? button(h, m, m.roomRecording ? '■ Stop recording' : '● Start recording', 'record', { id: 'record', variant: `primary record-button${m.roomRecording ? ' stop' : ''}`, disabled: !m.canRecord, attrs: [h.Attribute('aria-label', m.roomRecording ? 'Stop recording' : 'Start recording')] }) : hint(h, 'Your host starts and stops the take.', 'guest-control'),
          m.recording ? button(h, m, 'Stop my recording', 'stop', { id: 'local-stop' }) : null,
          m.take && !m.recording && !m.roomRecording ? button(h, m, 'Review takes', 'takes', { id: 'review-last-take' }) : null,
        ]), h.div([h.Class('recorder-support')], [head(h, 'People', [h.span([h.Id('people-summary'), h.Class('hint')], [`${m.people.filter(p => p.status !== 'Disconnected').length} / 4 connected`])]),
          h.div([h.Id('people')], m.people.map(p => h.keyed('div')(p.id, [h.Class('person-row')], [h.span([h.Class(`presence${p.status === 'Disconnected' ? '' : ' online'}`)], []), h.strong([], [`${p.name}${p.host ? ' · HOST' : ''}`]), h.span([], [p.status]), p.error ? h.small([h.Class('person-error')], [p.error]) : null]))),
          h.details([h.Class('mic-details')], [h.summary([], ['Inspect mic gain']), gain(h, true)]),
        ])]),
      ])]),
    ]), takes(m, h),
  ]);
}
function recovery(m: Snapshot, h: H) {
  return h.details([h.Id('device-status'), h.Class(`device-status${m.recording ? ' is-recording' : ''}`)], [
    h.summary([], [h.span([h.Class('device-dot'), h.Attribute('aria-hidden', 'true')], []), h.span([h.Id('device-status-label'), h.Attribute('role', 'status')], [m.deviceStatus]), h.span([h.Id('upload-percent'), h.Class('device-percent')], [m.total ? `${m.percent}% uploaded` : '']), h.span([h.Class('device-disclosure')], ['Details'])]),
    h.div([h.Class('device-panel')], [head(h, 'On this device', [h.div([h.Class('track-actions')], [button(h, m, m.paused ? 'Resume uploads' : 'Pause uploads', 'pause', { id: 'pause-upload' }), button(h, m, 'Retry uploads', 'retry', { id: 'retry' })])]),
      h.p([h.Id('device-empty'), h.Class('hint'), ...hide(h, !!m.saved.length)], ['Local files and unfinished uploads will appear here.']),
      h.section([h.Id('recovery'), ...hide(h, !m.saved.length)], [h.progress([h.Id('upload-progress'), h.Attribute('max', '100'), h.Attribute('value', String(m.percent)), h.Attribute('aria-label', 'Upload progress for saved bytes')], []), hint(h, `${size(m.total - m.pending)} uploaded / ${size(m.total)} saved · ${size(m.pending)} buffered`, 'upload-detail'),
        h.div([h.Id('recovery-list')], m.saved.map(r => h.keyed('article')(r.id, [h.Class('recovery-row')], [h.span([h.Class('track-type')], [r.kind]), h.div([h.Class('track-info')], [h.strong([], [r.title]), h.small([], [r.detail]), h.progress([h.Attribute('max', '100'), h.Attribute('value', String(r.percent)), h.Attribute('aria-label', `${r.title} ${r.kind} upload progress`)], [])]), h.div([h.Class('track-actions')], [
          ...(r.playable ? [button(h, m, 'Preview local', 'local-play', { target: r.id, variant: 'text-button' }), button(h, m, 'Save local', 'save', { target: r.id, variant: 'text-button' })] : []), r.synced ? button(h, m, 'Remove copy', 'forget', { target: r.id, variant: 'text-button danger' }) : null,
        ])]))),
      ]),
      hint(h, m.uploadStatus, 'upload-state'),
      h.details([h.Class('storage-details')], [h.summary([], ['Storage & connection']), ...[['Saved on this device', 'local-bytes', size(m.total)], ['Awaiting upload', 'pending-bytes', size(m.pending)], ['Free local space', 'free-space', m.free], ['Upload path', 'upload-transport', m.paused ? 'Paused' : 'Direct to bucket']].map(([label, id, value]) => h.div([h.Class('metric')], [h.span([], [label!]), h.strong([h.Id(id!)], [value!])]))]),
    ]),
  ]);
}
function playback(h: H) {
  return h.dialog([h.Id('recording-playback'), h.Attribute('aria-labelledby', 'playback-title')], [h.div([h.Class('playback-heading')], [h.h2([h.Id('playback-title')], ['Your take']), h.button([h.Type('button'), h.Class('secondary'), h.DataAttribute('close-preview', ''), h.Attribute('aria-label', 'Close recording preview')], ['Close ✕'])]), h.p([h.Id('playback-status'), h.Class('hint'), h.Attribute('role', 'status')], []), h.video([h.Id('playback-video'), h.Attribute('controls', ''), h.Attribute('playsinline', ''), h.Attribute('preload', 'metadata'), h.Attribute('hidden', '')], []), h.audio([h.Id('playback-audio'), h.Attribute('controls', ''), h.Attribute('preload', 'metadata'), h.Attribute('hidden', '')], []), h.p([h.Id('playback-hint'), h.Class('tiny')], [])]);
}
export function view(m: Snapshot, h: H): Html[] {
  return [h.header([h.Class('topbar')], [button(h, m, 'Ⅱ doubletake', 'home', { variant: 'brand', attrs: [h.Attribute('aria-label', 'Doubletake home')] }), button(h, m, 'Sessions', 'home', { id: 'nav-sessions', variant: 'text-button' })]),
    h.div([h.Id('notice'), h.Attribute('role', 'status'), h.Class(`notice${m.goodNotice ? ' good' : ''}`), ...hide(h, !m.notice)], [h.span([h.Id('notice-message')], [m.notice]), button(h, m, '✕', 'dismiss', { id: 'notice-close', attrs: [h.Attribute('aria-label', 'Dismiss notification')] })]),
    home(m, h), studio(m, h), recovery(m, h), playback(h),
  ];
}
