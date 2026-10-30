# Capture interface

The visual direction is a Swiss-inspired recording console: a warm paper workspace, charcoal camera stage, a strict typographic/grid hierarchy, and a muted green signal color. Red is reserved for recording and input overload. The screen should feel like an instrument you can read while talking.

The app has three surfaces: **Sessions** to choose/create work, **Studio** to prepare and record, and **Takes** to inspect recordings grouped by take and participant. Studio and Takes switch in place, preserving capture and the call; Takes also supports a direct URL without device permissions. Playback uses one shared dialog. A single persistent device-status disclosure contains recording/upload state and all local recovery utilities, including offline. The home page has no marketing hero or onboarding cards.

The interaction model uses [progressive disclosure](https://www.nngroup.com/articles/progressive-disclosure/). Device selection and mic calibration are prominent in the greenroom. Once recording, Studio shows the timer, start/stop, people, and their reported recording states. Upload percentage and unuploaded bytes live in the persistent device status. Detailed mic history and connection/storage diagnostics live in native disclosure panels. Playback uses a native modal dialog with controls, Escape dismissal, focus handling, and explicit local-versus-uploaded source text.

Styles compile with [Tailwind CSS](https://tailwindcss.com/docs/installation/tailwind-cli). Semantic CSS variables follow the [shadcn/ui token convention](https://ui.shadcn.com/docs/theming): background/foreground, card, primary, secondary, muted, accent, destructive, border, input, and ring. This is a native TypeScript interface, not a React/shadcn component installation. Reusable semantic classes use Tailwind's component layer; literal utility classes handle local layouts. There are no runtime stylesheet/font CDNs, gradients, decorative dashboards, or marketing illustrations in the recording flow. Responsive layouts collapse the console into one column; focus rings, reduced motion, readable labels, and error text remain available.

## Mic-gain integration

Meter analysis and guidance are adapted from [bioshazard/mic-gain](https://github.com/bioshazard/mic-gain), commit `ba95dbce240d213fd171b39482b8ab28160feb37`:

- `mic-meter-worklet.js` inspects every sample and reports peak/RMS over approximately 50 ms windows.
- `mic-gain.ts` retains a ten-second graph, a recent maximum, near-ceiling windows, and five-second recent-peak guidance.
- `DevicePreview` connects the meter to the existing selected microphone stream. A silent sink keeps analysis active without feeding audio to speakers. It never modifies the stream used for recording or conferencing.
- The greenroom and studio share the same analysis and reset state. Device change/leave disconnects the worklet and closes its context. The live mic level remains beside the mute control while the detailed graph is collapsed.

The target is loudest peaks around −12 to −6 dBFS. A near-ceiling interval is a 50 ms window with a sample amplitude of at least 0.995; it is not a count of individual clipped samples. The check cannot detect every form of upstream analog distortion. Follow the original project's [usage notes](https://github.com/bioshazard/mic-gain#readme).
