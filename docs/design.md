# Capture interface

The visual direction is a Swiss-inspired recording console: a warm paper workspace, charcoal camera stage, a strict typographic/grid hierarchy, and a muted green signal color. Red is reserved for recording and input overload. The screen should feel like an instrument you can read while talking.

The app has three working surfaces: **Sessions** to choose/create work, **Studio** to prepare and record, and **Takes** to inspect recordings grouped by take and participant. Connection setup is a separate entry state, never a panel above the connected workspace. Studio and Takes switch in place, preserving capture and the call; Takes also supports a direct URL without device permissions. Playback uses one shared dialog. The home page has no marketing hero or onboarding cards.

## Journey and next actions

- **Disconnected:** paste connection JSON or load a file. Manual keys and setup help are disclosures. The primary connection action fits on a phone without scrolling through individual credentials. Reopening a studio URL explains how to reconnect; invited guests can reopen their original link instead.
- **Connected host:** successful connection clears credential fields and errors, closes the mobile keyboard, and moves focus/scroll to **Sessions**. Create session is visible immediately. Previous sessions show readiness and direct actions for Studio or Takes. A temporary bucket outage shows a retry message here; it does not return the user to login.
- **Bucket settings:** a compact header disclosure shows bucket, folder, access type and the memory-only lifetime. Disconnect returns to setup. Switching buckets/sessions is disabled while joined, with an explanation; Studio/Takes navigation remains available during capture.
- **Host preparation:** creating/opening a session goes to a named studio. Hosts can copy guest invitations or reopen a closed studio before requesting media permissions. Name/device selection and **Enter studio** are the main task. Checking devices reveals the actual preview and mic diagnostics; empty video frames and detailed calibration do not dominate the initial mobile view.
- **Invited guest:** a valid link opens the named studio's device setup directly, without bucket setup or an account. Closed studios explain how to regain entry. Invalid/expired invitations show a clear error while still loading local recovery.
- **In the studio:** call connectivity, local recording and upload progress are separate signals. Recording controls lead the mobile layout; optional diagnostics follow. Mute/camera controls expose pressed state. Leaving stops media/call resources and opens Takes when the session has recordings.
- **On this device:** local media and upload recovery are an in-flow disclosure, accessible from the header and recorder. It stays absent when there is nothing to recover. Opening it scrolls to the files; it never floats over forms or capture controls. Preview/export remains available offline and while disconnected. Nothing automatically deletes local originals.

Errors and confirmations use an in-flow status banner. User-triggered errors before joining move focus to it; background updates and live capture do not steal focus. Phone layouts are checked from 320px upward, including connection, connected Sessions, preflight, capture, review and recovery.

The interaction model uses [progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure/). Device selection leads the greenroom; calibration follows an actual device check. Once recording, Studio shows the timer, start/stop, people, and their reported recording states. Upload percentage and unuploaded bytes live in device status. Detailed mic history and connection/storage diagnostics live in native disclosure panels. Playback uses a native modal dialog with controls, Escape dismissal, focus handling, and explicit local-versus-uploaded source text.

The frontend uses [Foldkit](https://foldkit.dev/): a schema-defined model, typed messages, pure update/view functions, named effect commands, and a mount-owned studio driver. `studio-model.ts` contains only presentation summaries; `studio-message.ts` defines user intent and driver updates; `studio-view.ts` renders the interface. `studio-engine.ts` owns bucket capabilities, recording, upload recovery, WebRTC, timers and device lifetimes. Its scope releases media, listeners, upload timers and the recording lock on unmount. No HTML strings or `innerHTML` rendering are used.

Styles compile with [Tailwind CSS](https://tailwindcss.com/docs/installation/tailwind-cli). Semantic CSS variables follow the [shadcn/ui token convention](https://ui.shadcn.com/docs/theming): background/foreground, card, primary, secondary, muted, accent, destructive, border, input, and ring. Owned view helpers wrap `@foldkit/ui` headless buttons, with explicit variants, native disabled states, focus rings, `data-slot` markers and associated field labels. Native disclosures and the shared modal retain browser keyboard behavior; Studio/Takes tabs support arrows, Home/End and roving focus. There is no React dependency or runtime stylesheet/font CDN. Responsive layouts collapse the console into one column.

Credential inputs remain uncontrolled DOM fields. Commands receive only action names and non-secret IDs, then read connection details privately and clear the fields after connecting. Provider keys, invitation fragments, blobs, MediaStreams and credential files never enter Foldkit messages/model or browser persistence. DevTools are disabled. Video elements, mic meters/canvases and native playback are stable DOM islands; their drivers update media properties without recreating nodes as ordinary UI state changes.

## Mic-gain integration

Meter analysis and guidance are adapted from [bioshazard/mic-gain](https://github.com/bioshazard/mic-gain), commit `ba95dbce240d213fd171b39482b8ab28160feb37`:

- `mic-meter-worklet.js` inspects every sample and reports peak/RMS over approximately 50 ms windows.
- `mic-gain.ts` retains a ten-second graph, a recent maximum, near-ceiling windows, and five-second recent-peak guidance.
- `DevicePreview` connects the meter to the existing selected microphone stream. A silent sink keeps analysis active without feeding audio to speakers. It never modifies the stream used for recording or conferencing.
- The greenroom and studio share the same analysis and reset state. Device change/leave disconnects the worklet and closes its context. The live mic level remains beside the mute control while the detailed graph is collapsed.

The target is loudest peaks around −12 to −6 dBFS. A near-ceiling interval is a 50 ms window with a sample amplitude of at least 0.995; it is not a count of individual clipped samples. The check cannot detect every form of upstream analog distortion. Follow the original project's [usage notes](https://github.com/bioshazard/mic-gain#readme).
