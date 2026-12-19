# Qaaq devices: iOS Simulator / Android Emulator for agents (plan)

Goal: parity with the useful part of T3 Code's device support so a mobile developer can work daily in Qaaq:
agents list/open/close simulators and emulators, drive them with an `agent-device` command pinned to the
device, look at the screen (`device_screenshot`, image in the transcript), and the user watches live in a
**Device** panel (desktop 1280x800 and mobile 390x844) with basic input.

Reference only: T3 Code's `device_list` / `device_open` / `device_screenshot` / `device_close` tool contract
(product behaviour, no code). `agent-device` is a public MIT npm package (callstack/agent-device), used as a CLI.

## Inventory (19 Dec 2026)

- Qaaq today: nothing. No `simctl`/`adb`/emulator/`agent-device` anywhere in `packages/qaap-*`; the only
  "mobile preview" is the responsive web preview.
- This Mac: Xcode 26.2, runtime iOS 26.2; Android SDK at `~/Library/Android/sdk` (platform-tools/adb,
  emulator, one arm64 system image, user AVD `Medium_Phone_API_36.1`), **no cmdline-tools/avdmanager**, adb
  and emulator not on PATH; `agent-device` not on PATH (T3 keeps its own copies in `~/.t3/tools`).
- `simctl io <udid> screenshot --type=jpeg` ≈ 0.5 s warm → ~2 fps polling is the realistic live stream.

## Status (19 Dec 2026)

Phase 1 shipped in one PR with these changes from the review: `device_run` (agent-device run by the backend, pinned
device, validated args/paths) next to the returned command; agent-device bundled as a dependency (no runtime npm);
gating also off on tenant/public multi-tenant backends; owned devices ("Qaaq iPhone", `Qaaq_Phone`); ledger with
owner pid + start time; same-origin guards; panel input = tap + Home (swipe/text later); Work Hub right-panel
"Device" view, IDE right area, mobile full-screen overlay; agent screenshots kept (newest 200) and shown in the
transcript for every harness via `screenshotId`. Live-verified on iOS and Android (see the HANDOFF entry).

Lessons that shaped the code: agent-device scopes device claims to the caller's cwd (always run it from one Qaaq
workspace dir); a SIGTERMed daemon leaves `daemon.json` that blocks later starts (retire it when its pid is dead);
the emulator launcher runs qemu in its own session (kill by AVD + `qaap.owner` token); Play Store images need the
adb key the running adb server holds (fail fast with an explanation on `unauthorized`).

## Phase 1 (this PR): local host, iOS + Android, panel, MCP tools

### Package `@theia/qaap-devices` (new, depends on `@theia/core` + `@theia/qaap-adapters` only)

- `common/qaap-device-protocol.ts`: DTOs (`QaapDeviceHost`, `QaapDevice {hostId:'local', id, platform,
  name, version, booted, physical}`, `QaapDeviceSession {sessionId, conversationId?, taskId?, hostId,
  deviceId, platform, name, command, bootedByQaaq, openedAt}`), API paths
  (`/qaap/api/agent-device`, `/qaap/api/user-device`), routes (`list`, `open`, `close`, `screenshot`,
  `input`, `stream`, `config`), tool names. Pure functions: `buildAgentDeviceCommand(...)`
  (shell-quoted), `parseSimctlDevices(json)`, `parseAdbDevices(text)`, `parseAvdList(...)`.
- `node/qaap-device-service.ts` (`BackendApplicationContribution`, singleton):
  - `enabled` = desktop runtime (`QAAP_DESKTOP`) or explicit `QAAP_DEVICES=1`, **and** not
    `isQaapHostedEnvironment()` (VPS: always off; `QAAP_DEVICES=0` forces off). Off ⇒ every route answers
    `{enabled:false}` / 404-ish error, no child process is ever spawned.
  - iOS backend: `xcrun simctl list devices available -j`, `boot`, `bootstatus -b`, `shutdown`,
    `io <udid> screenshot --type=png|jpeg -`. Android backend: SDK from `ANDROID_HOME`/`ANDROID_SDK_ROOT`/
    `~/Library/Android/sdk`; `emulator -list-avds`, `adb devices`, `adb -s <serial> emu avd name` to map
    running emulators to AVDs, boot with `emulator -avd <name> -no-window -no-audio -no-boot-anim
    -no-snapshot-save` (detached, PID tracked), wait `sys.boot_completed`, screenshot `adb exec-out
    screencap -p`, shutdown `adb -s <serial> emu kill` (+ kill PID).
  - Ownership rule: a device that was **already booted** when Qaaq opened it is never shut down by Qaaq
    (only its session is released). Only devices Qaaq booted (`bootedByQaaq`) are shut down when their
    last session closes.
  - Sessions keyed by conversation (falls back to task id). `open(conversation, device)` is idempotent per
    (conversation, device). Second conversation opening the same device → shares the device, the device
    is shut down only when no session references it.
  - `agent-device` resolution: `QAAP_AGENT_DEVICE_BIN` → `agent-device` on PATH → Qaaq tool cache
    `<qaap data>/tools/agent-device/<pinned version>` installed on demand with `npm install --prefix`
    (pinned `0.22.0`; install runs once, serialized; failure ⇒ open still succeeds, `command` absent and
    an explanatory `warning`). State isolated with `AGENT_DEVICE_HOME=<qaap data>/devices/agent-device`.
    Returned command: `AGENT_DEVICE_HOME=… <bin> --platform ios --udid <udid> --session qaaq-<id>`
    (Android: `--serial`). On session close: `agent-device close --session qaaq-<id>` best effort.
  - Live frames: one poll loop per device while ≥1 viewer subscribed (JPEG for iOS, PNG for Android,
    ≥400 ms between frames, skip identical buffers); stops when last viewer leaves.
  - Input from the panel: tap / swipe (normalized 0..1 coordinates → device points), text, home/back.
    Android via `adb shell input`; iOS via the pinned `agent-device` (`press x y`, `type`, `home`) on a
    panel session `qaaq-panel-<udid>` (requires agent-device; panel shows "view only" otherwise).
  - Cleanup: `onStop` closes every session (shutdown of Qaaq-booted devices, kill emulator PIDs,
    agent-device close + daemon shutdown). Crash/SIGKILL safety: a small ledger
    `<qaap data>/devices/booted-by-qaaq.json` (udid/serial/pid) written on boot; `onStart` shuts down
    leftovers listed there. Conversation archive/delete → `closeConversation(id)`.
- `node/qaap-user-device-endpoint.ts`: frontend-facing HTTP routes (same auth as the user preview
  endpoint), `stream` = multipart/x-mixed-replace (MJPEG-style) or SSE with base64 frames, plus an SSE
  `events` channel (session opened/closed) so the frontend can auto-reveal the panel.
- `browser/qaap-device-panel-widget.tsx` (`ReactWidget`): device picker (list, open/close), live frame
  `<img>` with tap/drag→input, text field, Home/Back, Screenshot buttons; empty/disabled states.
  Desktop: opens in the right side area beside the Work Hub; narrow (≤767px): main area full-screen with a
  back button. `browser/qaap-devices-frontend-contribution.ts`: command `qaap.devices.open` ("Devices"),
  hidden when `config.enabled` is false; listens to `events` and reveals the panel when an agent opens a
  device. Touch-scroll rules per `.cursor/rules/mobile-touch-accessibility.mdc`.

### Agent side (`@theia/qaap-cloud-workspace`, depends on qaap-devices)

- New token scope `device` in `QaapToolGateTokenScope`/`QaapAgentMcpTokenScope`, granted only when the
  device service is enabled.
- `node/qaap-agent-device-endpoint.ts` under `/qaap/api/agent-device/*`, authenticated like
  `qaap-agent-secret-endpoint.ts` (token → task → conversation; owner/cwd never from the body).
- Shim `resources/qaap-delegate-mcp.mjs`: toolset `device` with `device_list`, `device_open`
  (`{deviceId?, platform?}` → `{device, command, warning?}`), `device_screenshot` (`{deviceId?}` → text +
  MCP `image` content, scaled down to ≤1000px long edge to save tokens), `device_close`
  (`{deviceId?, shutdown?}`). Added to the catalog/hot toolset list and to the system-prompt guidance
  (when to use, "run the returned command for taps/text/launch", "never simctl/adb directly to drive").
- Conversation archive/delete hooks call the device service.

### Tests

Pure parsers/command builder, ownership/ref-count rules with a fake runner (no real simctl), endpoint
auth (scope required), shim tool listing for toolset `device`, VPS gating (hosted ⇒ disabled, no spawn).

### Verification

Isolated instance (`QAAP_DESKTOP=1`, port 39666, fake HOME) + OpenCode Big Pickle: agent opens a test app
on Qaaq-created simulator `qaap-test-…`, taps a button, `device_screenshot` shows in the transcript; panel
live at 1280x800 and 390x844 (Playwright headless Chrome). Then: archive conversation ⇒ device shut down;
kill backend ⇒ restart reaps; `ps` shows no `emulator`/agent-device daemons from Qaaq.

## Later phases (documented, not in this PR)

1. SSH device hosts (remote Mac/Linux): run the same service over the existing `qaap-remote` SSH plumbing.
2. Higher-fps stream (simctl `recordVideo` H.264 / `adb screenrecord` piped to MSE or WebRTC).
3. Physical devices, recordings surfaced as artifacts, per-thread panel scoping on multi-user hosts.
