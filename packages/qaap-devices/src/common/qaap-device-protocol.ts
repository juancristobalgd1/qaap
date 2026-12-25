// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Contract shared by the Qaaq device service (node), the agent device tools (qaap-cloud-workspace endpoint + MCP
 * shim) and the Work Hub Device panel (browser). Pure: no Node or DOM imports.
 *
 * Model: a device host (phase 1: only `local`, this machine) runs iOS Simulators (macOS + Xcode) and Android
 * Emulators (Android SDK). A *session* binds one device to one conversation. Agents drive the device through
 * `device_run` (agent-device run by the backend, pinned to the session's device) or, on harnesses without a
 * sandbox, through the returned `command`. The user watches it live in the Device panel.
 */

export type QaapDevicePlatform = 'ios' | 'android';

export const QAAP_DEVICE_LOCAL_HOST_ID = 'local';

/** Longest `device_run` timeout, in ms. Larger requests are refused (never clamped); the MCP shim and the endpoint agree. */
export const QAAP_DEVICE_RUN_MAX_TIMEOUT_MS = 300_000;
/** Longest `device_open` wait the MCP shim gives: the worst-case boot (iOS 240 s, Android 300 s) plus a margin. */
export const QAAP_DEVICE_OPEN_HTTP_TIMEOUT_MS = 330_000;

/** Name prefix of the simulators / AVDs Qaaq creates and owns. Only these are ever reaped at startup. */
export const QAAP_OWNED_DEVICE_NAME_PREFIX = 'Qaaq ';
/** AVD names cannot contain spaces: owned AVDs use this prefix instead. */
export const QAAP_OWNED_AVD_NAME_PREFIX = 'Qaaq_';

export interface QaapDevice {
    readonly hostId: string;
    /** iOS: simulator UDID. Android: AVD name (stable across boots; the running serial is in `serial`). */
    readonly id: string;
    readonly platform: QaapDevicePlatform;
    readonly name: string;
    /** e.g. `iOS 26.2`, `Android 16 (API 36)`. */
    readonly version?: string;
    readonly booted: boolean;
    /** Android only: `emulator-5554` when running. */
    readonly serial?: string;
    /** Created by Qaaq (name prefix): safe to shut down / reap. */
    readonly ownedByQaaq: boolean;
}

export interface QaapDevicePlatformStatus {
    readonly platform: QaapDevicePlatform;
    readonly available: boolean;
    /** Why it is unavailable (no Xcode, no Android SDK, not macOS…). */
    readonly detail?: string;
}

export type QaapDeviceHostKind = 'local' | 'ssh';

export interface QaapDeviceHost {
    readonly id: string;
    readonly label: string;
    readonly kind?: QaapDeviceHostKind;
    /** SSH target (`user@host` or `user@host:port`) for remote SSH hosts. */
    readonly target?: string;
    readonly platforms: readonly QaapDevicePlatformStatus[];
}

/** Saved configuration for a remote SSH device host (desktop only). */
export interface QaapDeviceSshHostConfig {
    readonly id: string;
    readonly label: string;
    /** SSH destination (`user@host` or SSH config alias). */
    readonly target: string;
    readonly port?: number;
    readonly identityFile?: string;
    /** Optional remote Android SDK root override. */
    readonly androidSdkRoot?: string;
}

export interface QaapDeviceSshHostAddRequest {
    readonly id?: string;
    readonly label: string;
    readonly target: string;
    readonly port?: number;
    readonly identityFile?: string;
    readonly androidSdkRoot?: string;
}

export interface QaapDeviceSshHostAddResponse {
    readonly host: QaapDeviceHost;
    readonly config: QaapDeviceSshHostConfig;
}

export interface QaapDeviceSshHostRemoveResponse {
    readonly removed: boolean;
    readonly hostId: string;
}

export interface QaapDeviceSessionInfo {
    readonly sessionId: string;
    readonly conversationId: string;
    readonly hostId: string;
    readonly deviceId: string;
    readonly platform: QaapDevicePlatform;
    readonly name: string;
    /** Android only: `emulator-5554` when running. */
    readonly serial?: string;
    /** Qaaq booted it for this session: it is shut down when the last session on it closes. */
    readonly bootedByQaaq: boolean;
    readonly openedAt: number;
}

/** A device currently being booted/opened by the user panel or an agent. */
export interface QaapDeviceOpeningInfo {
    readonly hostId: string;
    readonly deviceId: string;
    readonly platform: QaapDevicePlatform;
    readonly name: string;
    readonly startedAt: number;
}

export interface QaapDeviceListRequest {
    readonly hostId?: string;
    /** Only `open` (no simctl/adb inventory): cheap enough for the panel to poll. `devices`/`hosts` come back empty. */
    readonly sessionsOnly?: boolean;
}

export interface QaapDeviceListResponse {
    readonly enabled: boolean;
    readonly hosts: readonly QaapDeviceHost[];
    readonly devices: readonly QaapDevice[];
    /** Sessions of the calling conversation (agent) or of every conversation (user panel). */
    readonly open: readonly QaapDeviceSessionInfo[];
    /** Devices currently booting/opening so the panel can display a top loader immediately. */
    readonly opening?: readonly QaapDeviceOpeningInfo[];
}

export interface QaapDeviceOpenRequest {
    readonly hostId?: string;
    /** From `device_list`. Absent: reuse or create a Qaaq-owned device of `platform`. */
    readonly deviceId?: string;
    /** Needed without `deviceId` when both platforms are available. */
    readonly platform?: QaapDevicePlatform;
}

export interface QaapDeviceOpenResponse {
    readonly session: QaapDeviceSessionInfo;
    readonly device: QaapDevice;
    /**
     * Full shell command (absolute, quoted) running agent-device pinned to this device and session, for harnesses
     * whose shell can reach it. Absent when agent-device is unavailable. `device_run` is always the safe path.
     */
    readonly command?: string;
    readonly warning?: string;
}

export interface QaapDeviceRunRequest {
    readonly hostId?: string;
    readonly deviceId?: string;
    /** agent-device arguments WITHOUT the binary and WITHOUT device/session selectors, e.g. `['press', '@e3', '--settle']`. */
    readonly args: readonly string[];
    readonly timeoutMs?: number;
}

export interface QaapDeviceRunResponse {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: boolean;
}

export interface QaapDeviceScreenshotRequest {
    readonly hostId?: string;
    readonly deviceId?: string;
    /** Longest edge in px (agent default 1000; the panel asks for full size). */
    readonly maxEdge?: number;
}

export interface QaapDeviceImage {
    /** base64 */
    readonly data: string;
    readonly mimeType: 'image/png' | 'image/jpeg';
}

export interface QaapDeviceScreenshotResponse {
    readonly deviceId: string;
    readonly image: QaapDeviceImage;
    /**
     * Agent screenshots are kept (newest 200) so the transcript can show them for every harness: the id travels in
     * the tool's text result, and the panel endpoint serves the image at {@link qaapDeviceScreenshotUrl}.
     */
    readonly screenshotId?: string;
}

/** Shape of a kept screenshot id (a UUID). */
export const QAAP_DEVICE_SCREENSHOT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Same-origin URL of a kept agent screenshot (served by the user device endpoint). */
export function qaapDeviceScreenshotUrl(screenshotId: string): string {
    return `${QAAP_USER_DEVICE_API_PATH}${QAAP_USER_DEVICE_ROUTES.screenshotFile}?id=${encodeURIComponent(screenshotId)}`;
}

export interface QaapDeviceCloseRequest {
    readonly hostId?: string;
    readonly deviceId?: string;
    /** Also turn it off, even if Qaaq did not boot it (never for a device another conversation still uses). */
    readonly shutdown?: boolean;
}

export interface QaapDeviceCloseResponse {
    readonly closed: readonly string[];
    readonly shutDown: readonly string[];
}

/** Panel input & quick device actions. Coordinates are normalized to the frame (0..1, origin top-left). */
export type QaapDeviceInputRequest =
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'tap'; readonly x: number; readonly y: number }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'touch'; readonly phase: 'down' | 'move' | 'up'; readonly x: number; readonly y: number }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'swipe'; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number; readonly durationMs?: number }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'home' }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'back' }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'text'; readonly text: string; readonly submit?: boolean }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'key'; readonly key: 'enter' | 'backspace' | 'wake' | 'lock' }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'appearance'; readonly mode: 'toggle' | 'light' | 'dark' }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'textSize'; readonly direction: 'increment' | 'decrement' }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'rotate' }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'openUrl'; readonly url: string }
    | { readonly hostId?: string; readonly deviceId: string; readonly kind: 'openSettings' };

/** One user-installed app on an open simulator/emulator. */
export interface QaapDeviceAppInfo {
    /** iOS bundle identifier or Android package name. */
    readonly id: string;
    /** Display name when available, otherwise {@link id}. */
    readonly name: string;
    readonly version?: string;
}

export interface QaapDeviceAppsResponse {
    readonly deviceId: string;
    readonly apps: readonly QaapDeviceAppInfo[];
}

export type QaapDeviceAppAction = 'launch' | 'relaunch' | 'terminate';

export interface QaapDeviceAppActionRequest {
    readonly hostId?: string;
    readonly deviceId: string;
    readonly appId: string;
    readonly action: QaapDeviceAppAction;
}

export interface QaapDeviceInstallRequest {
    readonly hostId?: string;
    readonly deviceId: string;
    /** Local absolute path to `.app` (iOS) or `.apk` (Android). */
    readonly path: string;
}

export interface QaapDeviceInstallResponse {
    readonly deviceId: string;
    readonly installed: boolean;
    readonly appName: string;
}

export type QaapDeviceErrorCode = 'disabled' | 'invalid' | 'not-found' | 'unavailable' | 'busy' | 'forbidden' | 'failed' | 'unauthorized';

export interface QaapDeviceErrorBody {
    readonly error: { readonly code: QaapDeviceErrorCode; readonly message: string };
}

export class QaapDeviceError extends Error {
    constructor(readonly code: QaapDeviceErrorCode, message: string) {
        super(message);
        this.name = 'QaapDeviceError';
    }
}

/** HTTP status for each error code. */
export const QAAP_DEVICE_ERROR_STATUS: Readonly<Record<QaapDeviceErrorCode, number>> = Object.freeze({
    disabled: 404,
    invalid: 400,
    'not-found': 404,
    unavailable: 503,
    busy: 409,
    forbidden: 403,
    failed: 500,
    unauthorized: 401,
});

/** Agent side: called by the per-task MCP shim with the delegation token (scope `device`). */
export const QAAP_AGENT_DEVICE_API_PATH = '/qaap/api/agent-device';
/** User side: called by the Device panel (signed-in user, same-origin only). */
export const QAAP_USER_DEVICE_API_PATH = '/qaap/api/user-device';

export type QaapAgentDeviceOperation = 'list' | 'open' | 'run' | 'screenshot' | 'close' | 'flow' | 'find';

export const QAAP_AGENT_DEVICE_ROUTES: Readonly<Record<QaapAgentDeviceOperation, string>> = Object.freeze({
    list: '/list',
    open: '/open',
    run: '/run',
    screenshot: '/screenshot',
    close: '/close',
    flow: '/flow',
    find: '/find',
});

/** MCP tool name per operation (toolset `device`). */
export const QAAP_DEVICE_TOOL_NAMES: Readonly<Record<QaapAgentDeviceOperation, string>> = Object.freeze({
    list: 'device_list',
    open: 'device_open',
    run: 'device_run',
    screenshot: 'device_screenshot',
    close: 'device_close',
    flow: 'device_flow',
    find: 'device_find',
});

/** The shim waits this long for a device_flow answer: the backend's 150 s flow deadline (queue wait included) plus a 90 s margin. */
export const QAAP_DEVICE_FLOW_HTTP_TIMEOUT_MS = 240_000;

/** User routes: GET config, GET list, GET apps, GET stream?deviceId= (multipart/x-mixed-replace), POST open/close/input/screenshot/app-action/install/hosts, DELETE hosts/:id. */
export const QAAP_USER_DEVICE_ROUTES = Object.freeze({
    config: '/config',
    list: '/list',
    hosts: '/hosts',
    open: '/open',
    close: '/close',
    input: '/input',
    screenshot: '/screenshot',
    stream: '/stream',
    screenshotFile: '/screenshots',
    apps: '/apps',
    appAction: '/app-action',
    install: '/install',
});

export interface QaapDeviceConfigResponse {
    readonly enabled: boolean;
    readonly platforms: readonly QaapDevicePlatformStatus[];
}

/**
 * DOM event (on `window`) that asks the Device panel to open: the transcript's device rows fire it, so a lower layer
 * can open the panel without a DI dependency. Desktop Work Hub: right panel; narrow viewport: full screen.
 */
export const QAAP_DEVICE_OPEN_PANEL_EVENT = 'qaap-devices:open-panel';

/** Conversation id used by the panel when the user opens a device by hand. */
export const QAAP_DEVICE_PANEL_CONVERSATION_ID = 'qaaq-device-panel';

/**
 * Whether device support may run in this process. Desktop only, never on a hosted / tenant / public multi-tenant
 * backend, never on Windows in phase 1. `QAAP_DEVICES=0` turns it off; nothing turns it on outside these rules.
 * Callers pass the results of the qaap-adapters runtime probes so this stays a pure function.
 */
export function isQaapDevicesEnabled(input: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly platform: string;
    readonly desktopRuntime: boolean;
    readonly hostedEnvironment: boolean;
    readonly tenantBackend: boolean;
    readonly publicMultiTenant: boolean;
}): boolean {
    const flag = input.env.QAAP_DEVICES?.trim().toLowerCase();
    if (flag === '0' || flag === 'false' || flag === 'off') {
        return false;
    }
    if (input.hostedEnvironment || input.tenantBackend || input.publicMultiTenant) {
        return false;
    }
    if (input.platform === 'win32') {
        return false;
    }
    return input.desktopRuntime;
}

/**
 * agent-device flags an agent may not pass to `device_run`: they would escape the session's pinned device,
 * session, state or daemon. Matched as `--flag` or `--flag=value`.
 *
 * Courtesy barrier only: the agent also receives the pinned command and has a shell, so this list is not a
 * security boundary. The real boundary is the device service (ownership, pinned device, Qaaq-managed lifecycle).
 */
export const QAAP_AGENT_DEVICE_FORBIDDEN_FLAGS: readonly string[] = Object.freeze([
    '--udid', '--serial', '--device', '--session', '--platform', '--config', '--state-dir',
    '--daemon-base-url', '--daemon-auth-token', '--remote', '--remote-config', '--target', '--physical', '--os',
    '--image-tag', '--device-mode', '--device-baseline', '--launch-console', '--save-script',
    '--ios-simulator-device-set', '--session-lock',
]);

/** Flag name prefixes refused in `device_run` (any flag starting with one of them, e.g. `--provider-url`). */
export const QAAP_AGENT_DEVICE_FORBIDDEN_FLAG_PREFIXES: readonly string[] = Object.freeze([
    '--provider', '--lease',
]);

/**
 * agent-device subcommands `device_run` refuses (lifecycle/connection is Qaaq's job). Courtesy barrier only, see
 * `QAAP_AGENT_DEVICE_FORBIDDEN_FLAGS`.
 */
export const QAAP_AGENT_DEVICE_FORBIDDEN_COMMANDS: readonly string[] = Object.freeze([
    'boot', 'connect', 'disconnect', 'auth', 'device', 'session', 'install-source', 'install-from-source',
    'shutdown', 'daemon', 'plugins', 'batch', 'replay', 'test',
]);

/**
 * Who is calling the device service. Agent calls come from the MCP token's task (never from the request body);
 * user calls come from the signed-in Device panel.
 */
export interface QaapDeviceCaller {
    readonly kind: 'agent' | 'user';
    readonly conversationId: string;
    /** Agent: the task's working directory. Relative path arguments of `device_run` resolve here and must stay inside it. */
    readonly cwd?: string;
    /** Agent: read-only turn (plan mode, delegated child): only list + screenshot are allowed. */
    readonly readOnly?: boolean;
}

/** DI identifier of the node device service; bound by the qaap-devices backend module to `QaapDeviceService`. */
export const QaapDeviceServiceApi = Symbol('QaapDeviceServiceApi');
/** What qaap-cloud-workspace and the user endpoint need from the node device service (`QaapDeviceService`). */
export interface QaapDeviceServiceApi {
    isEnabled(): boolean;
    /** True when at least one device is open in the panel or a conversation (keeps device tools hot). */
    hasOpenSessions?(): boolean;
    config(): Promise<QaapDeviceConfigResponse>;
    list(caller: QaapDeviceCaller, request: QaapDeviceListRequest): Promise<QaapDeviceListResponse>;
    open(caller: QaapDeviceCaller, request: QaapDeviceOpenRequest): Promise<QaapDeviceOpenResponse>;
    run(caller: QaapDeviceCaller, request: QaapDeviceRunRequest): Promise<QaapDeviceRunResponse>;
    screenshot(caller: QaapDeviceCaller, request: QaapDeviceScreenshotRequest): Promise<QaapDeviceScreenshotResponse>;
    close(caller: QaapDeviceCaller, request: QaapDeviceCloseRequest): Promise<QaapDeviceCloseResponse>;
    flow(caller: QaapDeviceCaller, request: QaapDeviceFlowRequest): Promise<QaapDeviceFlowResult>;
    find(caller: QaapDeviceCaller, request: QaapDeviceFindRequest): Promise<QaapDeviceFindResult>;
    /** Conversation archived/deleted: close all its sessions (shutting down what Qaaq booted). */
    closeConversation(conversationId: string): Promise<void>;
}

/** Hosts and devices addressed by a flow or find request (same meaning as in `device_run`). */
export interface QaapDeviceTargetRequest {
    readonly hostId?: string;
    readonly deviceId?: string;
    /** Optional platform hint when auto-opening or disambiguating an open device. */
    readonly platform?: QaapDevicePlatform;
}

export type QaapDeviceFlowOp = 'open' | 'openUrl' | 'tap' | 'fill' | 'type' | 'key' | 'swipe' | 'scroll' | 'back' | 'home' | 'wait' | 'assert';

export const QAAP_DEVICE_FLOW_OPS: readonly QaapDeviceFlowOp[] = Object.freeze(
    ['open', 'openUrl', 'tap', 'fill', 'type', 'key', 'swipe', 'scroll', 'back', 'home', 'wait', 'assert']
);

export interface QaapDeviceFlowStep {
    readonly op: QaapDeviceFlowOp;
    /** Visible text/label/value/id, matched as `text="<escaped>"`. */
    readonly target?: string;
    /** Raw agent-device selector (`label="X" role=button`, `id=".."`, `a || b`) or a snapshot ref `@eN`. */
    readonly selector?: string;
    /** open: bundle id / package / app display name. */
    readonly app?: string;
    /** openUrl: web URL or custom app deep link (`scheme://...`, no spaces or control characters). */
    readonly url?: string;
    /** fill/type text; wait/assert text. */
    readonly text?: string;
    /** key op: sent as keyboard action. */
    readonly key?: 'enter' | 'return' | 'dismiss';
    /** 0..1 normalized, sent to the native bridge (tap / swipe). */
    readonly x?: number;
    readonly y?: number;
    readonly x2?: number;
    readonly y2?: number;
    readonly direction?: 'up' | 'down' | 'left' | 'right';
    /** scroll until this visible text is on screen. */
    readonly until?: string;
    /** wait/assert for absence. */
    /** open: terminate the app first so the flow starts from its launch screen. */
    readonly relaunch?: boolean;
    readonly absent?: boolean;
    /** assert a state through `is`. */
    readonly state?: 'checked' | 'selected' | 'editable' | 'focused';
    /** wait with no target: plain sleep, 0..5000. */
    readonly waitMs?: number;
    /** wait/assert: 100..15000 (default wait 4000, assert 2500). */
    readonly timeoutMs?: number;
}

export interface QaapDeviceFlowRequest extends QaapDeviceTargetRequest {
    /** 1..30 steps. */
    readonly steps: readonly QaapDeviceFlowStep[];
    /** Default true. */
    readonly settle?: boolean;
    /** Default true: final compact interactive tree. */
    readonly includeTree?: boolean;
    /** Default false: attach a screenshot only when explicitly requested (visual/layout check). */
    readonly screenshot?: boolean;
}

export interface QaapDeviceFlowStepOutcome {
    readonly index: number;
    readonly op: QaapDeviceFlowOp;
    readonly ok: boolean;
    readonly ms: number;
    readonly detail?: string;
    readonly error?: string;
}

export interface QaapDeviceFlowResult {
    readonly ok: boolean;
    readonly completedSteps: number;
    readonly totalSteps: number;
    readonly durationMs: number;
    readonly deviceId?: string;
    readonly app?: string;
    /** Executed steps only. */
    readonly steps: readonly QaapDeviceFlowStepOutcome[];
    /** Compact lines such as `@e7 [cell] "Versión de iOS, 26.2"`, at most 60. */
    readonly tree?: readonly string[];
    readonly treeTruncated?: boolean;
    /** Only when `screenshot: true` was explicitly requested. */
    readonly image?: QaapDeviceImage;
    readonly note?: string;
}

export interface QaapDeviceFindRequest extends QaapDeviceTargetRequest {
    /** Case-insensitive substring over label, value and identifier. */
    readonly query?: string;
    /** Exact snapshot kind, e.g. `button` or `cell`. */
    readonly role?: string;
    /** 1..100, default 40. */
    readonly limit?: number;
}

export interface QaapDeviceFindResult {
    readonly app?: string;
    /** Number of matching nodes before `limit`. */
    readonly total: number;
    readonly lines: readonly string[];
}

/**
 * Lets the operator (or a plan) turn the device plugin off for one user. Checked for the authenticated owner on the
 * user endpoint and on agent calls; the default binding is always enabled.
 */
export const QaapDevicesEnablement = Symbol('QaapDevicesEnablement');
export interface QaapDevicesEnablement {
    isEnabledFor(owner: string | undefined): Promise<boolean>;
}
