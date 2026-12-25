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

import { BackendApplicationContribution } from '@theia/core/lib/node';
import { Disposable } from '@theia/core/lib/common/disposable';
import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isQaapPublicMultiTenantRuntime } from '@theia/qaap-adapters/lib/common/qaap-backend-isolation';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_AGENT_DEVICE_MAX_ARGS,
    isSafeAppId,
    isSafeDeviceHostId,
    isSafeDeviceId,
    readImageSize,
    validateInstallPackagePath
} from '../common/qaap-device-parsers';
import {
    QaapDeviceFlowSegment,
    QaapDeviceNativeInput,
    buildQaapDeviceFlowPlan,
    filterSnapshotNodes,
    listedSnapshotNodes,
    qaapDeviceFlowStepDetail,
    qaapDeviceSnapshotLine,
    qaapDeviceTree,
    readQaapBatchOutput
} from '../common/qaap-device-flow';
import {
    QAAP_DEVICE_LOCAL_HOST_ID,
    QAAP_DEVICE_PANEL_CONVERSATION_ID,
    QAAP_DEVICE_SCREENSHOT_ID_PATTERN,
    QaapDevice,
    QaapDeviceAppActionRequest,
    QaapDeviceAppsResponse,
    QaapDeviceCaller,
    QaapDeviceCloseRequest,
    QaapDeviceCloseResponse,
    QaapDeviceConfigResponse,
    QaapDeviceError,
    QaapDeviceFindRequest,
    QaapDeviceFindResult,
    QaapDeviceFlowRequest,
    QaapDeviceFlowResult,
    QaapDeviceFlowStepOutcome,
    QaapDeviceHost,
    QaapDeviceImage,
    QaapDeviceInputRequest,
    QaapDeviceInstallRequest,
    QaapDeviceInstallResponse,
    QaapDeviceListRequest,
    QaapDeviceListResponse,
    QaapDeviceOpenRequest,
    QaapDeviceOpenResponse,
    QaapDeviceOpeningInfo,
    QaapDevicePlatform,
    QaapDevicePlatformStatus,
    QaapDeviceRunRequest,
    QaapDeviceRunResponse,
    QaapDeviceScreenshotRequest,
    QaapDeviceScreenshotResponse,
    QaapDeviceServiceApi,
    QaapDeviceSessionInfo,
    QaapDeviceSshHostAddRequest,
    QaapDeviceSshHostAddResponse,
    QaapDeviceSshHostConfig,
    QaapDeviceSshHostRemoveResponse,
    isQaapDevicesEnabled
} from '../common/qaap-device-protocol';
import { QaapAndroidEmulatorBackend } from './qaap-android-emulator-backend';
import { QaapAgentDeviceCli } from './qaap-agent-device-cli';
import { QaapDeviceLedger } from './qaap-device-ledger';
import { QaapAndroidH264Session, QaapAndroidNativeTranscoder, QaapDeviceNativeBridge, QaapIosNativeSession } from './qaap-device-native-bridge';
import { QaapIosSimulatorBackend } from './qaap-ios-simulator-backend';
import { QaapSshDeviceBackend } from './qaap-ssh-device-backend';
import { terminateOwnedEmulatorsSync, terminateVerifiedEmulatorSync, withTimeout } from './qaap-device-process';

/** Longest edge an agent gets by default (tokens); the panel always gets full size. */
export const QAAP_AGENT_SCREENSHOT_MAX_EDGE = 1000;
/** A native iOS session that gives no frame within this time is killed; the simctl screenshot path takes over. */
const NATIVE_FIRST_FRAME_TIMEOUT_MS = 4_000;
/** After such a failure, the native bridge is not tried again for this device for a while. */
const NATIVE_FAILURE_COOLDOWN_MS = 60_000;
/**
 * A whole device_flow must finish within this, counted from the moment the request arrives (queue wait included).
 * A flow batch gets at most {@link FLOW_BATCH_TIMEOUT_MS}, and a failure capture or snapshot the time left.
 */
const FLOW_DEADLINE_MS = 150_000;
const FLOW_BATCH_TIMEOUT_MS = 90_000;
/** A flow that reaches its queue slot this late (ms since it arrived) answers `busy` without running anything. */
const FLOW_QUEUE_BUSY_MS = 60_000;
/** The least time a failure capture or snapshot gets, even after the deadline has passed. */
const FLOW_MIN_TAIL_MS = 5_000;
/** Pause after a native step (tap, swipe, home) when settle is on, before the next step. */
const NATIVE_SETTLE_MS = 180;
/** First-use build of the iOS runner can take minutes. It runs once per device, outside the device queue. */
const IOS_RUNNER_PREPARE_TIMEOUT_MS = 300_000;
/** A flow, find or run that arrives while the iOS runner is still preparing waits at most this long, then goes on. */
const IOS_RUNNER_WAIT_MS = 90_000;

/** Fallback pause between iOS frames when the native IOSurface bridge is unavailable. */
const IOS_FRAME_INTERVAL_MS = 120;
/** Target interval between Android frames when raw screencap + native JPEG transcoding is active (~15 FPS). */
const ANDROID_FAST_FRAME_INTERVAL_MS = 66;
/** Fallback pause between Android PNG frames when raw+JPEG transcoding is unavailable. */
const ANDROID_FRAME_INTERVAL_MS = 220;
/** A live stream stops after this many capture failures in a row. */
const MAX_FRAME_FAILURES = 5;
/** The agent-device session opened after a boot. Kept small so that boot (<= 300 s) + this fits the 330 s HTTP wait. */
/** Agent screenshots kept for the transcript. */
const KEPT_SCREENSHOTS = 200;
const AGENT_OPEN_TIMEOUT_MS = 280_000;
/** Each iOS shutdown at Theia's stop, and the whole agent-device release, get this long (Theia allows about 5 s). */
const STOP_STEP_TIMEOUT_MS = 2_000;
/** iPad simulators are 2x (points = pixels / 2); iPhones 3x. */
const IPAD_SCALE = 2;
const IPHONE_SCALE = 3;

/** One frame of a live stream. */
export interface QaapDeviceFrame {
    readonly data: Buffer;
    readonly mimeType: 'image/png' | 'image/jpeg';
    readonly width?: number;
    readonly height?: number;
}

export type QaapDeviceFrameListener = (frame: QaapDeviceFrame) => void | Promise<void>;

/** A device session: one conversation (or the user panel) holding one device. */
interface QaapDeviceSessionRecord {
    readonly sessionId: string;
    readonly conversationId: string;
    readonly openedAt: number;
    device: QaapDevice;
}

interface QaapDeviceFrameLoop {
    /** Each listener with the callback that ends its stream when the loop gives up (the device stopped answering). */
    readonly listeners: Map<QaapDeviceFrameListener, (() => void) | undefined>;
    running: boolean;
    /** Cuts the inter-frame sleep short after panel input so taps/swipes appear immediately. */
    wake?: () => void;
    /** Stops waiting for a native stream when all listeners unsubscribe. */
    stopNativeWait?: () => void;
}

/**
 * Owns the simulators and emulators of this machine: sessions per (conversation, device), boot and shutdown with
 * ownership rules, the agent-device session of each device, live frames and panel input.
 *
 * Ownership: a device Qaaq booted is shut down when its last session closes; a device that was already running is
 * never shut down unless the caller asks for it and no session still uses it. Nothing spawns while disabled.
 */
@injectable()
export class QaapDeviceService implements QaapDeviceServiceApi, BackendApplicationContribution {

    @inject(QaapIosSimulatorBackend)
    protected readonly ios: QaapIosSimulatorBackend;

    @inject(QaapAndroidEmulatorBackend)
    protected readonly android: QaapAndroidEmulatorBackend;

    @inject(QaapAgentDeviceCli)
    protected readonly cli: QaapAgentDeviceCli;

    @inject(QaapDeviceLedger)
    protected readonly ledger: QaapDeviceLedger;

    @inject(QaapDeviceNativeBridge) @optional()
    protected readonly nativeBridge?: QaapDeviceNativeBridge;

    @inject(QaapSshDeviceBackend) @optional()
    protected readonly ssh?: QaapSshDeviceBackend;

    /** Written as `qaap.owner` on the emulators this process starts. */
    protected readonly instanceToken: string = randomUUID();

    protected readonly sessions = new Map<string, QaapDeviceSessionRecord>();
    /** Devices currently being opened/booted, reported in `list()` so the panel shows a top loader immediately. */
    protected readonly openingDevices = new Map<string, QaapDeviceOpeningInfo>();
    /** Devices Qaaq booted, by device key, with what is needed to stop them. */
    protected readonly bootedByQaaq = new Map<string, { serial?: string; pid?: number }>();
    /**
     * Devices that were already running when Qaaq tried to boot them (another tool booted them in between). Qaaq never
     * shuts these down: they are not in `bootedByQaaq` and never get a ledger entry.
     */
    protected readonly alreadyRunning = new Set<string>();
    /** Devices whose agent-device session is open. */
    protected readonly agentDeviceQueues = new Map<string, Promise<void>>();
    protected readonly agentSessionOpen = new Set<string>();
    /** The iOS runner warm-up per device key, started once (it never rejects; see {@link warmIosRunner}). */
    protected readonly iosRunnerWarmups = new Map<string, Promise<void>>();
    /** Latest known device per device key (from inventory and sessions). */
    protected readonly knownDevices = new Map<string, QaapDevice>();
    protected readonly locks = new Map<string, Promise<unknown>>();
    protected readonly frameLoops = new Map<string, QaapDeviceFrameLoop>();
    protected readonly frameSizes = new Map<string, { width: number; height: number }>();
    /** Most recent live frame per device key so re-subscribing shows a frame at 0 ms. */
    protected readonly lastFrames = new Map<string, QaapDeviceFrame>();
    /** Persistent native macOS IOSurface + IndigoHID sessions per iOS device key. */
    protected readonly iosNativeSessions = new Map<string, QaapIosNativeSession>();
    /** Tracks whether the panel toggled an iOS simulator into landscape-left orientation. */
    protected readonly iosLandscape = new Map<string, boolean>();
    protected readonly iosNativeStarting = new Map<string, Promise<QaapIosNativeSession | undefined>>();
    /** Native sessions that have delivered at least one frame. */
    protected readonly iosNativeFramed = new WeakSet<QaapIosNativeSession>();
    /** Per device: no native bridge until this time, after a helper that gave no frame (the simctl path is used meanwhile). */
    protected readonly iosNativeCooldownUntil = new Map<string, number>();
    /** How long a started native session may stay silent before it is killed and the simctl path takes over. */
    protected nativeFirstFrameTimeoutMs = NATIVE_FIRST_FRAME_TIMEOUT_MS;
    /** Persistent native macOS raw-RGBA->JPEG transcoders per Android device key. */
    protected readonly androidTranscoders = new Map<string, QaapAndroidNativeTranscoder>();
    /** Active Android H.264 VideoToolbox decoders per device key (~27-30 FPS live streaming). */
    protected readonly androidH264Decoders = new Map<string, QaapAndroidH264Session>();
    /** Active `adb exec-out screenrecord` (or SSH-wrapped) producer processes per device key. */
    protected readonly androidH264Producers = new Map<string, ChildProcess>();
    /** Per device: skip H.264 streaming until this time after a stream failure (falls back to polling). */
    protected readonly androidH264CooldownUntil = new Map<string, number>();

    /** Inputs to the pure gating rule. Overridable in tests. */
    protected enablementInput(): Parameters<typeof isQaapDevicesEnabled>[0] {
        return {
            env: process.env,
            platform: process.platform,
            desktopRuntime: isQaapDesktopRuntime(),
            hostedEnvironment: isQaapHostedEnvironment(),
            tenantBackend: isQaapTenantBackendMode(),
            publicMultiTenant: isQaapPublicMultiTenantRuntime()
        };
    }

    isEnabled(): boolean {
        return isQaapDevicesEnabled(this.enablementInput());
    }

    /** True when any device is currently open (panel or conversation) so the tool planner keeps device tools hot. */
    hasOpenSessions(): boolean {
        return this.sessions.size > 0;
    }

    async config(): Promise<QaapDeviceConfigResponse> {
        if (!this.isEnabled()) {
            return {
                enabled: false,
                platforms: [
                    { platform: 'ios', available: false, detail: 'Device support runs only in the desktop app.' },
                    { platform: 'android', available: false, detail: 'Device support runs only in the desktop app.' }
                ]
            };
        }
        const [ios, android] = await Promise.all([this.ios.status(), this.android.status()]);
        return { enabled: true, platforms: [ios, android] };
    }

    async list(caller: QaapDeviceCaller, request: QaapDeviceListRequest): Promise<QaapDeviceListResponse> {
        this.requireEnabled();
        await this.checkHost(request.hostId);
        const open = this.sessionInfos(caller);
        const opening = [...this.openingDevices.values()];
        if (request.sessionsOnly) {
            return { enabled: true, hosts: [], devices: [], open, opening };
        }
        const inventory = await this.inventory(request.hostId);
        return {
            enabled: true,
            hosts: inventory.hosts,
            devices: inventory.devices,
            open,
            opening
        };
    }

    /** Registers and probes a remote SSH device host (desktop user panel). */
    async addSshHost(request: QaapDeviceSshHostAddRequest): Promise<QaapDeviceSshHostAddResponse> {
        this.requireEnabled();
        if (!this.ssh) {
            throw new QaapDeviceError('unavailable', 'Remote SSH device hosts are not available in this build.');
        }
        return this.ssh.addHost(request);
    }

    /** Removes a saved remote SSH device host and closes any open sessions on it. */
    async removeSshHost(hostId: string): Promise<QaapDeviceSshHostRemoveResponse> {
        this.requireEnabled();
        if (!this.ssh) {
            throw new QaapDeviceError('unavailable', 'Remote SSH device hosts are not available in this build.');
        }
        const targets = [...this.sessions.values()].filter(session => session.device.hostId === hostId);
        if (targets.length > 0) {
            await this.closeSessions(targets, { shutdown: false });
        }
        for (const [key, device] of [...this.knownDevices.entries()]) {
            if (device.hostId === hostId) {
                this.knownDevices.delete(key);
            }
        }
        return this.ssh.removeHost(hostId);
    }

    async open(caller: QaapDeviceCaller, request: QaapDeviceOpenRequest): Promise<QaapDeviceOpenResponse> {
        this.requireEnabled();
        this.requireNotReadOnly(caller, 'device_open');
        const sshHost = await this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        if (request.platform !== undefined && request.platform !== 'ios' && request.platform !== 'android') {
            throw new QaapDeviceError('invalid', 'platform must be "ios" or "android".');
        }
        const targetHostId = request.hostId ?? QAAP_DEVICE_LOCAL_HOST_ID;
        // Fast path: when opening a specific device we already know (panel click or after device_list),
        // avoid running a full two-platform inventory scan before acquiring the device lock.
        let requested = request.deviceId !== undefined
            ? this.knownDeviceForOpen(request.deviceId, request.platform, targetHostId)
            : undefined;
        if (!requested) {
            const inventory = await this.inventory(request.hostId);
            const targetHost = inventory.hosts.find(host => host.id === targetHostId) ?? inventory.hosts[0];
            const hostDevices = inventory.devices.filter(device => device.hostId === targetHostId);
            requested = await this.resolveOpenDevice(targetHost?.platforms ?? [], hostDevices, request, sshHost);
        }
        const key = deviceKey(requested);
        const openingRecord: QaapDeviceOpeningInfo = {
            hostId: requested.hostId,
            deviceId: requested.id,
            platform: requested.platform,
            name: requested.name,
            startedAt: Date.now()
        };
        this.openingDevices.set(key, openingRecord);
        try {
            return await this.withDeviceLock(key, async () => {
                // Re-read only this platform's device list under the lock (1 fast query instead of both platforms).
                let device = await this.currentDeviceOnPlatform(requested!);
                if (!device.booted) {
                    device = await this.bootDevice(device);
                } else if (device.hostId === QAAP_DEVICE_LOCAL_HOST_ID && device.platform === 'android' && device.serial) {
                    await this.android.ensureAwake?.(device.serial);
                }
                this.knownDevices.set(key, device);
                const warnings: string[] = [];
                const existing = this.sessions.get(sessionKey(caller.conversationId, key));
                if (existing) {
                    existing.device = device;
                }
                const session = existing ?? this.createSession(caller.conversationId, device);
                if (!existing && this.otherConversationsHold(caller.conversationId, key)) {
                    warnings.push('This device is already open in another conversation; both use the same device.');
                }
                const isRemote = device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID;
                if (!isRemote && !this.cli.isAvailable()) {
                    warnings.push('agent-device is not available in this build: device_run cannot drive it, and no command is returned.');
                }
                // Pre-warm the native iOS bridge right away so the first frame + HID touch arrive in milliseconds.
                if (!isRemote && device.platform === 'ios' && this.nativeBridge?.isSupported()) {
                    void this.heldAgentDeviceKeys.exit(() => this.ensureIosNativeSession(key, device)).catch(() => undefined);
                }
                if (!isRemote && device.platform === 'ios' && this.cli.isAvailable()) {
                    this.warmIosRunner(key, device);
                }
                const command = isRemote
                    ? (sshHost && this.ssh ? this.ssh.buildCommand(sshHost, device) : undefined)
                    : (this.cli.isAvailable() ? this.safeCommand(device) : undefined);
                // No agent-device call here: the agent's first `device_run ["open", "<app>"]` creates the session (the first
                // one on a fresh install also builds agent-device's iOS runner, which takes minutes).
                return {
                    session: this.sessionInfo(session, device),
                    device,
                    command,
                    warning: warnings.length > 0 ? warnings.join(' ') : undefined
                };
            });
        } finally {
            if (this.openingDevices.get(key) === openingRecord) {
                this.openingDevices.delete(key);
            }
        }
    }

    async run(caller: QaapDeviceCaller, request: QaapDeviceRunRequest): Promise<QaapDeviceRunResponse> {
        this.requireEnabled();
        this.requireNotReadOnly(caller, 'device_run');
        await this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        if (!Array.isArray(request.args) || request.args.length === 0 || request.args.length > QAAP_AGENT_DEVICE_MAX_ARGS) {
            throw new QaapDeviceError('invalid', `args must have 1 to ${QAAP_AGENT_DEVICE_MAX_ARGS} items.`);
        }
        const session = this.findSession(caller, request.deviceId, request.hostId);
        const device = session.device;
        if (device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID) {
            const host = await this.requireSshHost(device.hostId);
            return this.ssh!.runAgentDevice(host, device, request.args, request.timeoutMs);
        }
        if (!this.cli.isAvailable()) {
            throw new QaapDeviceError('unavailable', 'agent-device is not available in this build.');
        }
        const key = deviceKey(device);
        await this.waitForIosRunnerWarmup(key);
        const output = await this.serializeAgentDevice(key, () => this.cli.run(device, request.args, caller.cwd, request.timeoutMs));
        if (output.exitCode === 0) {
            if (request.args[0] === 'close') {
                this.agentSessionOpen.delete(key);
            } else if (request.args[0] === 'open') {
                this.agentSessionOpen.add(key);
            }
        }
        return output;
    }

    /**
     * Runs a whole multi-step flow on one device in one queue slot. Auto-attaches to the Device panel's open
     * simulator (or opens one) when the conversation has no open device yet, so an entire journey runs in a single
     * turn. Batchable steps go to agent-device as batches (one request per up to 12 steps); tap by coordinates,
     * swipe, home and plain sleeps run natively. Stops at the first failed step and returns the compact screen tree
     * as text (no screenshot unless `screenshot: true` was explicitly requested).
     */
    async flow(caller: QaapDeviceCaller, request: QaapDeviceFlowRequest): Promise<QaapDeviceFlowResult> {
        // The deadline starts here: the queue wait and any capture count inside the same FLOW_DEADLINE_MS.
        const received = Date.now();
        this.requireEnabled();
        this.requireNotReadOnly(caller, 'device_flow');
        await this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        const segments = buildQaapDeviceFlowPlan(request);
        if (!this.cli.isAvailable()) {
            throw new QaapDeviceError('unavailable', 'agent-device is not available in this build.');
        }
        const device = await this.resolveOrOpenDeviceForFlow(caller, request);
        const key = deviceKey(device);
        await this.waitForIosRunnerWarmup(key);
        return this.serializeAgentDevice(key, () => this.runFlow(caller, device, key, request, segments, received));
    }

    /** Lists the interactive elements of the current screen (`snapshot -i`), filtered by text and kind. */
    async find(caller: QaapDeviceCaller, request: QaapDeviceFindRequest): Promise<QaapDeviceFindResult> {
        this.requireEnabled();
        await this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        if (!this.cli.isAvailable()) {
            throw new QaapDeviceError('unavailable', 'agent-device is not available in this build.');
        }
        const device = this.resolveDeviceForFind(caller, request);
        const key = deviceKey(device);
        await this.waitForIosRunnerWarmup(key);
        const output = await this.serializeAgentDevice(key, async () => {
            if (!this.agentSessionOpen.has(key) && !(await this.ensureAgentSession(device))) {
                throw new QaapDeviceError('failed', 'The agent-device session for this device could not be opened.');
            }
            return this.cli.snapshotInternal(device);
        });
        if (output.exitCode !== 0 || !isRecordLike(output.json)) {
            throw new QaapDeviceError('failed', `agent-device snapshot failed: ${output.stderr || output.stdout}`.trim());
        }
        const matches = filterSnapshotNodes(listedSnapshotNodes(output.json.data), request);
        const limit = request.limit ?? 40;
        return {
            total: matches.length,
            lines: matches.slice(0, limit).map(qaapDeviceSnapshotLine)
        };
    }

    async screenshot(caller: QaapDeviceCaller, request: QaapDeviceScreenshotRequest): Promise<QaapDeviceScreenshotResponse> {
        this.requireEnabled();
        await this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        const maxEdge = this.resolveMaxEdge(caller, request.maxEdge);
        const device = this.findSession(caller, request.deviceId, request.hostId).device;
        const raw = await this.captureStill(device);
        const image = maxEdge === undefined
            ? raw
            : await this.resizeStill(device, raw, maxEdge);
        const screenshotId = caller.kind === 'agent' ? await this.keepScreenshot(image) : undefined;
        return {
            deviceId: device.id,
            image: { data: image.data.toString('base64'), mimeType: image.mimeType },
            ...(screenshotId ? { screenshotId } : {})
        };
    }

    /**
     * The body of {@link flow}, run inside the device's queue slot. `received` is when the request arrived: the
     * deadline counts from there, so a flow that waited too long in the queue answers `busy` without running.
     */
    protected async runFlow(
        caller: QaapDeviceCaller,
        device: QaapDevice,
        key: string,
        request: QaapDeviceFlowRequest,
        segments: readonly QaapDeviceFlowSegment[],
        received: number
    ): Promise<QaapDeviceFlowResult> {
        if (Date.now() - received >= FLOW_QUEUE_BUSY_MS) {
            throw new QaapDeviceError('busy', 'device busy, retry later');
        }
        const started = Date.now();
        const settle = request.settle !== false;
        /** The time left of the flow's deadline, never less than {@link FLOW_MIN_TAIL_MS} (for a failure capture). */
        const budgetLeft = (): number => Math.max(FLOW_MIN_TAIL_MS, FLOW_DEADLINE_MS - (Date.now() - received));
        const steps = request.steps;
        const outcomes: QaapDeviceFlowStepOutcome[] = [];
        let failed = false;
        let tree: { lines: string[]; truncated: boolean } | undefined;
        let segmentStarted = Date.now();
        const fail = (index: number, error: string): void => {
            failed = true;
            outcomes.push({ index, op: steps[index].op, ok: false, ms: Date.now() - segmentStarted, error });
        };
        const needsAgentSession = segments.some(segment => segment.kind === 'batch');
        if (needsAgentSession && !this.agentSessionOpen.has(key) && steps[0].op !== 'open') {
            if (!(await this.ensureAgentSession(device, budgetLeft()))) {
                throw new QaapDeviceError('failed', 'The agent-device session for this device could not be opened.');
            }
        }
        for (const segment of segments) {
            if (failed) {
                break;
            }
            const remaining = FLOW_DEADLINE_MS - (Date.now() - received);
            const stepIndex = segment.kind === 'batch' ? segment.steps[0].stepIndex : segment.stepIndex;
            if (remaining <= 0) {
                fail(Math.min(stepIndex, steps.length - 1), `The flow passed its ${FLOW_DEADLINE_MS / 1000} s limit.`);
                break;
            }
            segmentStarted = Date.now();
            if (segment.kind === 'native') {
                try {
                    const detail = await this.runNativeFlowStep(device, segment.input);
                    outcomes.push({ index: segment.stepIndex, op: steps[segment.stepIndex].op, ok: true, ms: Date.now() - segmentStarted, ...(detail ? { detail } : {}) });
                    if (settle && segment.input.op !== 'sleep') {
                        // Let the screen settle after a tap, swipe or home before the next step reads it.
                        await new Promise<void>(resolve => setTimeout(resolve, NATIVE_SETTLE_MS));
                    }
                } catch (error) {
                    fail(segment.stepIndex, error instanceof Error ? error.message : String(error));
                }
                this.wakeFrameLoop(key);
                continue;
            }
            const output = await this.cli.runBatchInternal(device, segment.steps, Math.min(FLOW_BATCH_TIMEOUT_MS, remaining));
            this.wakeFrameLoop(key);
            const realSteps = segment.steps.filter(batchStep => batchStep.stepIndex < steps.length);
            if (output.json === undefined && realSteps.length > 0) {
                // No JSON back: the CLI timed out or died. Which step it was on is unknown, so the message names the range.
                const first = realSteps[0].stepIndex;
                const last = realSteps[realSteps.length - 1].stepIndex;
                fail(first, `timed out; the device may still be running steps from ${first}..${last}`);
                continue;
            }
            const readout = readQaapBatchOutput(output.json, (output.stderr || output.stdout).trim() || 'agent-device batch failed.');
            for (let position = 0; position < segment.steps.length; position++) {
                const batchStep = segment.steps[position];
                const result = readout.results[position];
                if (batchStep.stepIndex >= steps.length) {
                    // The final screen tree: when it fails the flow still succeeds, the tree is just left out.
                    if (result?.ok === true) {
                        tree = qaapDeviceTree(listedSnapshotNodes(result.data));
                    }
                    continue;
                }
                if (result === undefined) {
                    fail(batchStep.stepIndex, readout.failure ?? 'The step did not run.');
                    break;
                }
                if (!result.ok) {
                    fail(batchStep.stepIndex, result.error ?? readout.failure ?? 'The step failed.');
                    break;
                }
                const detail = qaapDeviceFlowStepDetail(batchStep.command, result.data);
                outcomes.push({
                    index: batchStep.stepIndex,
                    op: steps[batchStep.stepIndex].op,
                    ok: true,
                    ms: result.durationMs,
                    ...(detail ? { detail } : {})
                });
                if (batchStep.command === 'open') {
                    this.agentSessionOpen.add(key);
                }
            }
        }
        if (failed && tree === undefined) {
            const snapshot = await this.cli.snapshotInternal(device, budgetLeft());
            if (snapshot.exitCode === 0 && isRecordLike(snapshot.json)) {
                tree = qaapDeviceTree(listedSnapshotNodes(snapshot.json.data));
            }
        }
        // Text-first (DeviceDive): never capture or send a screenshot unless the caller explicitly asked for one.
        // On failure the compact screen tree above already lists every interactive label for self-correction.
        const image = request.screenshot === true ? await this.flowImage(device, budgetLeft()) : undefined;
        const app = steps.find(step => step.op === 'open')?.app;
        const treeWanted = request.includeTree !== false;
        return {
            ok: !failed,
            completedSteps: outcomes.filter(outcome => outcome.ok).length,
            totalSteps: steps.length,
            durationMs: Date.now() - started,
            deviceId: device.id,
            ...(app !== undefined ? { app } : {}),
            steps: outcomes,
            ...(tree !== undefined ? { tree: tree.lines, ...(tree.truncated ? { treeTruncated: true } : {}) } : {}),
            ...(treeWanted && tree === undefined ? { note: 'screen tree unavailable' } : {}),
            ...(image !== undefined ? { image } : {})
        };
    }

    /** One native flow step, through the same path the panel input uses. Returns a short detail. */
    protected async runNativeFlowStep(
        device: QaapDevice,
        input: QaapDeviceNativeInput
    ): Promise<string | undefined> {
        switch (input.op) {
            case 'openUrl':
                await this.performInput(device, { deviceId: device.id, kind: 'openUrl', url: input.url });
                return input.url;
            case 'tap':
                await this.performInput(device, { deviceId: device.id, kind: 'tap', x: input.x, y: input.y });
                return undefined;
            case 'swipe':
                await this.performInput(device, {
                    deviceId: device.id, kind: 'swipe', x1: input.x1, y1: input.y1, x2: input.x2, y2: input.y2, durationMs: input.durationMs
                });
                return undefined;
            case 'home':
                await this.performInput(device, { deviceId: device.id, kind: 'home' });
                return undefined;
            case 'sleep':
                await new Promise<void>(resolve => setTimeout(resolve, input.ms));
                return `slept ${input.ms}ms`;
        }
    }

    /**
     * A jpeg-sized capture of the device for a failed flow or a requested screenshot. Never fails the flow; the capture
     * gets at most `budgetMs` (the time left of the flow's deadline).
     */
    protected async flowImage(device: QaapDevice, budgetMs: number): Promise<QaapDeviceImage | undefined> {
        try {
            const image = await withTimeout((async () => {
                const raw = await this.captureStill(device);
                return this.resizeStill(device, raw, QAAP_AGENT_SCREENSHOT_MAX_EDGE);
            })(), budgetMs, 'The device capture timed out.');
            return { data: image.data.toString('base64'), mimeType: image.mimeType };
        } catch (error) {
            console.warn(`[qaap] flow capture failed for ${device.id}:`, error);
            return undefined;
        }
    }

    /**
     * Prepares the iOS XCTest runner in the background so the first flow does not pay the build. Once per device: the
     * warm-up runs outside the device queue (it is not an agent-device call a flow waits behind), and a flow, find or
     * run that arrives meanwhile waits for it through {@link waitForIosRunnerWarmup}. Never blocks open.
     */
    protected warmIosRunner(key: string, device: QaapDevice): void {
        if (this.iosRunnerWarmups.has(key)) {
            return;
        }
        // Detached from any queue slot this call happens to run in: the warm-up must not borrow that slot's key.
        const warming = this.heldAgentDeviceKeys.exit(() => this.cli.run(device, ['prepare', 'ios-runner'], undefined, IOS_RUNNER_PREPARE_TIMEOUT_MS))
            .then(result => {
                if (result.exitCode !== 0) {
                    console.warn(`[qaap] agent-device prepare ios-runner failed for ${device.id}: ${result.stderr || result.stdout}`);
                }
            })
            .catch(error => console.warn(`[qaap] agent-device prepare ios-runner failed for ${device.id}:`, error));
        this.iosRunnerWarmups.set(key, warming);
    }

    /** Waits for a device's iOS runner warm-up, at most {@link IOS_RUNNER_WAIT_MS}, then goes on either way. */
    protected async waitForIosRunnerWarmup(key: string): Promise<void> {
        const warming = this.iosRunnerWarmups.get(key);
        if (warming === undefined) {
            return;
        }
        try {
            await withTimeout(warming, IOS_RUNNER_WAIT_MS, 'The iOS runner is still being prepared.');
        } catch {
            // Still preparing: the call goes on and agent-device waits for the runner itself.
        }
    }

    /** Directory of the kept agent screenshots. Overridable in tests. */
    protected screenshotDirectory(): string {
        return path.join(os.homedir(), '.qaap', 'devices', 'screenshots');
    }

    /** Keeps an agent screenshot for the transcript (newest {@link KEPT_SCREENSHOTS} only). Never fails the tool call. */
    protected async keepScreenshot(image: { data: Buffer; mimeType: 'image/png' | 'image/jpeg' }): Promise<string | undefined> {
        try {
            const directory = this.screenshotDirectory();
            await fs.promises.mkdir(directory, { recursive: true });
            const id = randomUUID();
            await fs.promises.writeFile(path.join(directory, `${id}${image.mimeType === 'image/png' ? '.png' : '.jpg'}`), image.data);
            const entries = await Promise.all((await fs.promises.readdir(directory)).map(async name => ({
                name, mtime: (await fs.promises.stat(path.join(directory, name))).mtimeMs
            })));
            entries.sort((a, b) => b.mtime - a.mtime);
            await Promise.all(entries.slice(KEPT_SCREENSHOTS).map(entry => fs.promises.rm(path.join(directory, entry.name), { force: true })));
            return id;
        } catch (error) {
            console.warn('[qaap] could not keep a device screenshot:', error);
            return undefined;
        }
    }

    /** A kept agent screenshot, for the transcript. */
    async readScreenshot(id: string): Promise<{ data: Buffer; mimeType: 'image/png' | 'image/jpeg' }> {
        this.requireEnabled();
        if (!QAAP_DEVICE_SCREENSHOT_ID_PATTERN.test(id)) {
            throw new QaapDeviceError('invalid', 'Unknown screenshot id.');
        }
        for (const [extension, mimeType] of [['.jpg', 'image/jpeg'], ['.png', 'image/png']] as const) {
            try {
                return { data: await fs.promises.readFile(path.join(this.screenshotDirectory(), `${id}${extension}`)), mimeType };
            } catch {
                // Try the other extension.
            }
        }
        throw new QaapDeviceError('not-found', 'This screenshot is no longer kept.');
    }

    /**
     * Closes the caller's sessions. Not gated on the plugin being on: a device left open must still be closed (and
     * shut down) after the plugin is turned off.
     */
    async close(caller: QaapDeviceCaller, request: QaapDeviceCloseRequest): Promise<QaapDeviceCloseResponse> {
        this.requireNotReadOnly(caller, 'device_close');
        await this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        const targets = [...this.sessions.values()].filter(session =>
            (caller.kind === 'user' || session.conversationId === caller.conversationId)
            && (request.deviceId === undefined || session.device.id === request.deviceId)
            && (request.hostId === undefined || session.device.hostId === request.hostId)
        );
        const result = await this.closeSessions(targets, { shutdown: request.shutdown === true, agent: caller.kind === 'agent' });
        // User explicitly asked to stop a running device from the Device list that has no open Qaaq session.
        if (caller.kind === 'user' && request.shutdown === true && request.deviceId !== undefined && !result.shutDown.includes(request.deviceId)) {
            const candidate = this.knownDeviceById(request.deviceId, request.hostId)
                ?? (await this.inventory(request.hostId)).devices.find(device => device.id === request.deviceId
                    && (request.hostId === undefined || device.hostId === request.hostId));
            if (candidate) {
                const key = deviceKey(candidate);
                const shutDown = [...result.shutDown];
                await this.withDeviceLock(key, async () => {
                    if (this.hasSessionsOnDevice(key)) {
                        return;
                    }
                    const fresh = await this.currentDeviceOnPlatform(candidate);
                    if (!fresh.booted) {
                        return;
                    }
                    this.closeNativeResources(key, fresh);
                    const booted = this.bootedByQaaq.get(key);
                    this.agentSessionOpen.delete(key);
                    if (this.cli.isAvailable()) {
                        await this.serializeAgentDevice(key, () => this.cli.closeSession(fresh));
                    }
                    try {
                        if (await this.stopDevice(fresh, { ...booted, ledgerBooted: true })) {
                            shutDown.push(fresh.id);
                            this.knownDevices.set(key, { ...fresh, booted: false, serial: undefined });
                        }
                    } finally {
                        this.bootedByQaaq.delete(key);
                        this.alreadyRunning.delete(key);
                    }
                });
                return { closed: result.closed, shutDown };
            }
        }
        return result;
    }

    async closeConversation(conversationId: string): Promise<void> {
        if (!this.isEnabled()) {
            return;
        }
        const targets = [...this.sessions.values()].filter(session => session.conversationId === conversationId);
        try {
            await this.closeSessions(targets, { shutdown: false });
        } catch (error) {
            console.warn('[qaap] Could not close device sessions of a conversation:', error);
        }
    }

    /** Startup: warm up the native macOS bridge (non-blocking) and shut down leftover Qaaq-owned devices. */
    async onStart(): Promise<void> {
        if (!this.isEnabled()) {
            return;
        }
        this.nativeBridge?.warmUp();
        try {
            const dead = await this.ledger.takeDeadEntries();
            if (dead.length === 0) {
                return;
            }
            const inventory = await this.inventory();
            for (const entry of dead) {
                if (!entry.ownedByQaaq) {
                    continue;
                }
                const device = inventory.devices.find(candidate => candidate.platform === entry.platform && candidate.id === entry.deviceId);
                if (!device?.booted || !device.ownedByQaaq) {
                    continue;
                }
                try {
                    await this.stopDevice(device, { ledgerBooted: true, pid: entry.emulatorPid });
                } catch (error) {
                    console.warn(`[qaap] Could not shut down leftover ${device.platform} device ${device.id}:`, error);
                }
            }
        } catch (error) {
            console.warn('[qaap] Could not reap leftover devices:', error);
        }
    }

    /**
     * Shutdown, within about 5 s in total. In order: (1) SIGTERM the emulator processes Qaaq started, synchronously,
     * each after checking its command line; (2) shut down the iOS simulators Qaaq booted, in parallel, each capped;
     * (3) release the agent-device sessions and the daemon, best-effort and capped as a whole.
     */
    async onStop(): Promise<void> {
        if (!this.isEnabled()) {
            return;
        }
        for (const loop of this.frameLoops.values()) {
            this.endFrameListeners(loop);
        }
        this.nativeBridge?.disposeAllSync();
        this.iosNativeSessions.clear();
        this.androidTranscoders.clear();
        for (const producer of this.androidH264Producers.values()) {
            try {
                producer.kill('SIGTERM');
            } catch {
                // Ignore already-exited producers.
            }
        }
        this.androidH264Producers.clear();
        this.androidH264Decoders.clear();
        this.android.closeAllInputSessionsSync?.();
        const booted = [...this.bootedByQaaq.entries()];
        // 1. Synchronous signals first, nothing awaited before them (the process may exit at the first await):
        //    emulators Qaaq started, and the agent-device daemon (which also ends its sessions and iOS runner).
        for (const [key, info] of booted) {
            if (key.startsWith('android:')) {
                if (info.pid !== undefined) {
                    terminateVerifiedEmulatorSync(info.pid);
                }
                // qemu runs in its own session: also match it by AVD and this instance's owner token.
                terminateOwnedEmulatorsSync(key.slice('android:'.length), this.instanceToken);
            }
        }
        this.cli.shutdownDaemonSync();
        // 2. Simulators Qaaq booted, and the ledger entries that would otherwise be reaped on the next start.
        //    All in parallel, each capped.
        const stepTwo = booted.map(([key]) => {
            if (!key.startsWith('ios:') && !key.startsWith('android:')) {
                const remoteDevice = this.knownDevices.get(key);
                if (remoteDevice && this.ssh) {
                    return withTimeout(
                        this.ssh.getHost(remoteDevice.hostId).then(host => host ? this.ssh!.shutdown(host, remoteDevice) : false),
                        STOP_STEP_TIMEOUT_MS,
                        'remote device shutdown timed out'
                    );
                }
                return Promise.resolve();
            }
            const platform: QaapDevicePlatform = key.startsWith('ios:') ? 'ios' : 'android';
            const id = key.slice(platform.length + 1);
            const forget = withTimeout(this.ledger.remove(platform, id), STOP_STEP_TIMEOUT_MS, 'ledger update timed out');
            return platform === 'ios'
                ? Promise.allSettled([forget, withTimeout(this.ios.shutdown(id), STOP_STEP_TIMEOUT_MS, 'simulator shutdown timed out')])
                : forget;
        });
        await Promise.allSettled(stepTwo);
        for (const [key] of booted) {
            this.bootedByQaaq.delete(key);
        }
        this.agentSessionOpen.clear();
        this.sessions.clear();
    }

    /** Panel input: tap, touch (down/move/up), swipe, or Home button. Coordinates are normalized 0..1. */
    async input(request: QaapDeviceInputRequest): Promise<void> {
        this.requireEnabled();
        await this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        const device = this.findSession(this.panelCaller(), request.deviceId, request.hostId).device;
        await this.performInput(device, request);
    }

    /** Lists user-installed apps on an open device (user panel only). */
    async listApps(deviceId: string, hostId?: string): Promise<QaapDeviceAppsResponse> {
        this.requireEnabled();
        await this.checkHost(hostId);
        this.checkDeviceId(deviceId);
        const device = this.findSession(this.panelCaller(), deviceId, hostId).device;
        if (device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID) {
            const host = await this.requireSshHost(device.hostId);
            const apps = await this.ssh!.listApps(host, device);
            return { deviceId: device.id, apps };
        }
        const apps = device.platform === 'ios'
            ? await this.ios.listApps(device.id)
            : await this.android.listApps(this.requireSerial(device));
        return { deviceId: device.id, apps };
    }

    /** Launches, relaunches or terminates an installed app on an open device (user panel only). */
    async appAction(request: QaapDeviceAppActionRequest): Promise<void> {
        this.requireEnabled();
        await this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        if (!isSafeAppId(request.appId)) {
            throw new QaapDeviceError('invalid', 'appId is not a valid bundle identifier or package name.');
        }
        if (request.action !== 'launch' && request.action !== 'relaunch' && request.action !== 'terminate') {
            throw new QaapDeviceError('invalid', 'action must be "launch", "relaunch" or "terminate".');
        }
        const device = this.findSession(this.panelCaller(), request.deviceId, request.hostId).device;
        if (device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID) {
            const host = await this.requireSshHost(device.hostId);
            await this.ssh!.appAction(host, device, request.appId, request.action);
            this.wakeFrameLoop(deviceKey(device));
            return;
        }
        if (device.platform === 'ios') {
            if (request.action === 'terminate') {
                await this.ios.terminateApp(device.id, request.appId);
            } else {
                if (request.action === 'relaunch') {
                    await this.ios.terminateApp(device.id, request.appId, { ignoreNotRunning: true });
                }
                await this.ios.launchApp(device.id, request.appId);
            }
        } else {
            const serial = this.requireSerial(device);
            if (request.action === 'terminate') {
                await this.android.terminateApp(serial, request.appId);
            } else {
                if (request.action === 'relaunch') {
                    await this.android.terminateApp(serial, request.appId);
                }
                await this.android.launchApp(serial, request.appId);
            }
        }
        this.wakeFrameLoop(deviceKey(device));
    }

    /** Installs a local `.app` (iOS) or `.apk` (Android) onto an open device (user panel only). */
    async installApp(request: QaapDeviceInstallRequest): Promise<QaapDeviceInstallResponse> {
        this.requireEnabled();
        this.checkDeviceId(request.deviceId);
        const device = this.findSession(this.panelCaller(), request.deviceId).device;
        const checked = validateInstallPackagePath(request.path, device.platform);
        if (!checked.ok) {
            throw new QaapDeviceError('invalid', checked.message);
        }
        const verifiedPath = this.verifyInstallPackagePathOnDisk(checked.path, device.platform);
        if (device.platform === 'ios') {
            await this.ios.installApp(device.id, verifiedPath);
        } else {
            await this.android.installApp(this.requireSerial(device), verifiedPath);
        }
        this.wakeFrameLoop(deviceKey(device));
        return { deviceId: device.id, installed: true, appName: path.basename(verifiedPath) };
    }

    /** Overridable in tests. Verifies the target exists on disk and matches `.app` dir / `.apk` file. */
    protected verifyInstallPackagePathOnDisk(targetPath: string, platform: QaapDevicePlatform): string {
        let stat: fs.Stats;
        try {
            stat = fs.statSync(targetPath);
        } catch {
            throw new QaapDeviceError('invalid', 'The dropped package path does not exist on this computer.');
        }
        if (platform === 'ios' && !stat.isDirectory()) {
            throw new QaapDeviceError('invalid', 'iOS Simulator installation requires a .app bundle directory.');
        }
        if (platform === 'android' && !stat.isFile()) {
            throw new QaapDeviceError('invalid', 'Android Emulator installation requires an .apk file.');
        }
        return targetPath;
    }

    /** One panel input on a device. device_flow's native steps use the same path. */
    protected async performInput(device: QaapDevice, request: QaapDeviceInputRequest): Promise<void> {
        const key = deviceKey(device);
        if (device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID) {
            const host = await this.requireSshHost(device.hostId);
            if (request.kind === 'tap' || request.kind === 'touch') {
                this.assertUnitCoord(request.x, request.y);
            } else if (request.kind === 'swipe') {
                this.assertUnitCoord(request.x1, request.y1);
                this.assertUnitCoord(request.x2, request.y2);
            }
            const needsSize = request.kind === 'tap' || request.kind === 'swipe';
            const size = needsSize ? await this.frameSize(device) : undefined;
            await this.ssh!.input(host, device, request, size);
            this.wakeFrameLoop(key);
            return;
        }
        if (request.kind === 'home') {
            if (device.platform === 'ios') {
                const native = await this.ensureIosNativeSession(key, device);
                if (native?.sendHome()) {
                    return;
                }
                await this.runAgentDevice(device, ['home']);
            } else {
                await this.android.home(this.requireSerial(device));
                this.wakeFrameLoop(key);
            }
            return;
        }
        if (request.kind === 'back') {
            if (device.platform === 'ios') {
                const native = await this.ensureIosNativeSession(key, device);
                if (native?.sendSwipe(0.02, 0.5, 0.65, 0.5, 220)) {
                    return;
                }
                await this.runAgentDevice(device, ['back']);
            } else {
                await this.android.back(this.requireSerial(device));
                this.wakeFrameLoop(key);
            }
            return;
        }
        if (request.kind === 'text') {
            if (device.platform === 'ios') {
                await this.runAgentDevice(device, ['type', request.text]);
                if (request.submit) {
                    await this.runAgentDevice(device, ['keyboard', 'enter']);
                }
            } else {
                await this.android.typeText(this.requireSerial(device), request.text, request.submit);
                this.wakeFrameLoop(key);
            }
            return;
        }
        if (request.kind === 'key') {
            if (device.platform === 'ios') {
                if (request.key === 'enter') {
                    await this.runAgentDevice(device, ['keyboard', 'enter']);
                } else if (request.key === 'backspace') {
                    await this.runAgentDevice(device, ['keyboard', 'backspace']);
                } else if (request.key === 'wake') {
                    const native = await this.ensureIosNativeSession(key, device);
                    native?.requestFrame();
                } else {
                    await this.runAgentDevice(device, ['lock']);
                }
            } else {
                await this.android.pressKey(this.requireSerial(device), request.key);
                this.wakeFrameLoop(key);
            }
            return;
        }
        if (request.kind === 'appearance') {
            if (device.platform === 'ios') {
                await this.ios.setAppearance(device.id, request.mode);
            } else {
                await this.android.setAppearance(this.requireSerial(device), request.mode);
            }
            this.wakeFrameLoop(key);
            return;
        }
        if (request.kind === 'textSize') {
            if (device.platform === 'ios') {
                await this.ios.stepTextSize(device.id, request.direction);
            } else {
                await this.android.stepTextSize(this.requireSerial(device), request.direction);
            }
            this.wakeFrameLoop(key);
            return;
        }
        if (request.kind === 'rotate') {
            if (device.platform === 'android') {
                await this.android.rotate(this.requireSerial(device));
                this.wakeFrameLoop(key);
            } else {
                const nextLandscape = !(this.iosLandscape.get(key) === true);
                await this.runAgentDevice(device, ['orientation', nextLandscape ? 'landscape-left' : 'portrait']);
                this.iosLandscape.set(key, nextLandscape);
                const native = await this.ensureIosNativeSession(key, device);
                native?.setOrientation?.(nextLandscape);
                this.wakeFrameLoop(key);
            }
            return;
        }
        if (request.kind === 'openUrl') {
            if (device.platform === 'ios') {
                await this.ios.openUrl(device.id, request.url);
            } else {
                await this.android.openUrl(this.requireSerial(device), request.url);
            }
            this.wakeFrameLoop(key);
            return;
        }
        if (request.kind === 'openSettings') {
            if (device.platform === 'ios') {
                await this.ios.openSettings(device.id);
            } else {
                await this.android.openSettings(this.requireSerial(device));
            }
            this.wakeFrameLoop(key);
            return;
        }
        if (request.kind === 'touch') {
            this.assertUnitCoord(request.x, request.y);
            if (device.platform === 'ios') {
                const native = await this.ensureIosNativeSession(key, device);
                if (native?.sendTouch(request.phase, request.x, request.y)) {
                    return;
                }
                // Fallback without native bridge: map touch up to a tap.
                if (request.phase === 'up') {
                    await this.fallbackIosTap(device, request.x, request.y);
                }
            }
            return;
        }
        if (request.kind === 'swipe') {
            this.assertUnitCoord(request.x1, request.y1);
            this.assertUnitCoord(request.x2, request.y2);
            const durationMs = typeof request.durationMs === 'number' && Number.isFinite(request.durationMs)
                ? Math.max(40, Math.min(2000, Math.round(request.durationMs)))
                : 180;
            if (device.platform === 'ios') {
                const native = await this.ensureIosNativeSession(key, device);
                if (native?.sendSwipe(request.x1, request.y1, request.x2, request.y2, durationMs)) {
                    return;
                }
                const size = await this.frameSize(device);
                const scale = /ipad/i.test(device.name) ? IPAD_SCALE : IPHONE_SCALE;
                await this.runAgentDevice(device, [
                    'swipe',
                    String(Math.round((request.x1 * size.width) / scale)),
                    String(Math.round((request.y1 * size.height) / scale)),
                    String(Math.round((request.x2 * size.width) / scale)),
                    String(Math.round((request.y2 * size.height) / scale)),
                    String(durationMs)
                ]);
            } else {
                const size = await this.frameSize(device);
                await this.android.swipe(
                    this.requireSerial(device),
                    Math.round(request.x1 * size.width),
                    Math.round(request.y1 * size.height),
                    Math.round(request.x2 * size.width),
                    Math.round(request.y2 * size.height),
                    durationMs
                );
                this.wakeFrameLoop(key);
            }
            return;
        }
        this.assertUnitCoord(request.x, request.y);
        if (device.platform === 'ios') {
            const native = await this.ensureIosNativeSession(key, device);
            if (native?.sendTap(request.x, request.y)) {
                return;
            }
            await this.fallbackIosTap(device, request.x, request.y);
        } else {
            const size = await this.frameSize(device);
            await this.android.tap(this.requireSerial(device), Math.round(request.x * size.width), Math.round(request.y * size.height));
            this.wakeFrameLoop(key);
        }
    }

    protected assertUnitCoord(x: number, y: number): void {
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
            throw new QaapDeviceError('invalid', 'x and y must be between 0 and 1.');
        }
    }

    protected async fallbackIosTap(device: QaapDevice, normX: number, normY: number): Promise<void> {
        const size = await this.frameSize(device);
        const x = Math.round(normX * size.width);
        const y = Math.round(normY * size.height);
        const scale = /ipad/i.test(device.name) ? IPAD_SCALE : IPHONE_SCALE;
        await this.runAgentDevice(device, ['press', String(Math.round(x / scale)), String(Math.round(y / scale))]);
    }

    /**
     * Live frames of a device for one listener. One capture loop per device runs while at least one listener is
     * subscribed. On macOS iOS uses the persistent CoreSimulator IOSurface stream (~30 FPS, ~3 ms encode); Android
     * uses raw screencap + native JPEG transcoding (~15 FPS). Both fall back transparently to simctl/screencap PNG.
     */
    /** Throws what {@link subscribeFrames} would throw for this device, without subscribing (a stream checks before its headers). */
    checkStreamable(deviceId: string, hostId?: string): QaapDevice {
        this.requireEnabled();
        this.checkDeviceId(deviceId);
        const device = this.knownDeviceById(deviceId, hostId);
        if (!device) {
            throw new QaapDeviceError('not-found', 'No device with that id on this computer.');
        }
        return device;
    }

    subscribeFrames(deviceId: string, listener: QaapDeviceFrameListener, onEnd?: () => void, hostId?: string): Disposable {
        const device = this.checkStreamable(deviceId, hostId);
        const key = deviceKey(device);
        let loop = this.frameLoops.get(key);
        if (!loop) {
            loop = { listeners: new Map(), running: false };
            this.frameLoops.set(key, loop);
        }
        const current = loop;
        current.listeners.set(listener, onEnd);
        const cached = this.lastFrames.get(key);
        if (cached) {
            Promise.resolve(listener(cached)).catch(error => console.warn('[qaap] A frame listener failed:', error));
        }
        // Resume paused native iOS bridge immediately when a viewer attaches.
        const existingNative = this.iosNativeSessions.get(key);
        if (existingNative?.isAlive()) {
            existingNative.setPaused(false);
        }
        if (!current.running) {
            current.running = true;
            // Background work: it must not inherit a device queue slot the subscriber might be holding.
            this.heldAgentDeviceKeys.exit(() => this.runFrameLoop(key, current)).catch(error => console.warn('[qaap] Frame loop stopped:', error));
        }
        return Disposable.create(() => {
            current.listeners.delete(listener);
            if (current.listeners.size === 0) {
                current.stopNativeWait?.();
                current.wake?.();
                const native = this.iosNativeSessions.get(key);
                if (native?.isAlive()) {
                    native.setPaused(true);
                }
            }
        });
    }

    protected wakeFrameLoop(key: string): void {
        this.frameLoops.get(key)?.wake?.();
    }

    /** Removes every listener of a loop and calls its end callback. */
    protected endFrameListeners(loop: QaapDeviceFrameLoop): void {
        const ends = [...loop.listeners.values()];
        loop.listeners.clear();
        for (const end of ends) {
            try {
                end?.();
            } catch (error) {
                console.warn('[qaap] A frame stream end callback failed:', error);
            }
        }
    }

    // ---- device lifecycle -------------------------------------------------

    protected async resolveOpenDevice(
        platforms: readonly QaapDevicePlatformStatus[],
        devices: readonly QaapDevice[],
        request: QaapDeviceOpenRequest,
        sshHost?: QaapDeviceSshHostConfig
    ): Promise<QaapDevice> {
        if (request.deviceId !== undefined) {
            const device = devices.find(candidate => candidate.id === request.deviceId
                && (request.platform === undefined || candidate.platform === request.platform));
            if (!device) {
                throw new QaapDeviceError('not-found', 'No device with that id on this computer. Call device_list first.');
            }
            return device;
        }
        const available = platforms.filter(status => status.available);
        if (available.length === 0) {
            const details = platforms.map(status => status.detail).filter((detail): detail is string => Boolean(detail)).join(' ');
            throw new QaapDeviceError('unavailable', details || 'Neither the iOS Simulator nor the Android Emulator is available on this computer.');
        }
        let platform: QaapDevicePlatform | undefined = request.platform;
        if (platform === undefined) {
            if (available.length > 1) {
                throw new QaapDeviceError('invalid', 'platform is required: both the iOS Simulator and the Android Emulator are available.');
            }
            platform = available[0].platform;
        }
        const chosen = platforms.find(candidate => candidate.platform === platform);
        if (!chosen?.available) {
            throw new QaapDeviceError('unavailable', chosen?.detail ?? `The ${platform} platform is not available.`);
        }
        const owned = devices.find(device => device.platform === platform && device.ownedByQaaq);
        if (owned) {
            return owned;
        }
        if (sshHost) {
            const firstOnHost = devices.find(device => device.platform === platform);
            if (!firstOnHost) {
                throw new QaapDeviceError('not-found', `No ${platform} device was found on SSH host ${sshHost.label}.`);
            }
            return firstOnHost;
        }
        return platform === 'ios' ? this.ios.createOwned() : this.android.createOwned();
    }

    /**
     * Boots a device. Qaaq records it as booted by Qaaq (ledger included) only when this call started it. A device
     * that was already running (`alreadyRunning`) is used but never recorded and never shut down later. A failed boot
     * is cleaned up by the backend, which knows whether it started anything.
     */
    protected async bootDevice(device: QaapDevice): Promise<QaapDevice> {
        const key = deviceKey(device);
        if (device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID) {
            const host = await this.requireSshHost(device.hostId);
            const remoteBoot = await this.ssh!.boot(host, device, this.instanceToken);
            if (remoteBoot.alreadyRunning) {
                this.alreadyRunning.add(key);
            } else {
                this.alreadyRunning.delete(key);
                this.bootedByQaaq.set(key, { serial: remoteBoot.device.serial });
            }
            return remoteBoot.device;
        }
        if (device.platform === 'ios') {
            const iosBoot = await this.ios.boot(device.id);
            if (iosBoot.alreadyRunning) {
                this.alreadyRunning.add(key);
                return { ...device, booted: true };
            }
            this.alreadyRunning.delete(key);
            this.bootedByQaaq.set(key, {});
            await this.recordLedger(device, undefined, undefined);
            return { ...device, booted: true };
        }
        const started = await this.android.boot(device.id, this.instanceToken);
        if (started.alreadyRunning) {
            this.alreadyRunning.add(key);
            return { ...device, booted: true, serial: started.serial };
        }
        this.alreadyRunning.delete(key);
        this.bootedByQaaq.set(key, { serial: started.serial, pid: started.pid });
        await this.recordLedger(device, started.serial, started.pid);
        return { ...device, booted: true, serial: started.serial };
    }

    /** Known device matching `deviceId` (and optional `platform`/`hostId`), avoiding a full two-platform inventory before open. */
    protected knownDeviceForOpen(
        deviceId: string,
        platform: QaapDevicePlatform | undefined,
        hostId: string = QAAP_DEVICE_LOCAL_HOST_ID
    ): QaapDevice | undefined {
        const prefix = hostId === QAAP_DEVICE_LOCAL_HOST_ID ? '' : `${hostId}:`;
        if (platform !== undefined) {
            return this.knownDevices.get(`${prefix}${platform}:${deviceId}`);
        }
        return this.knownDevices.get(`${prefix}ios:${deviceId}`) ?? this.knownDevices.get(`${prefix}android:${deviceId}`);
    }

    /** Refreshes only the target platform's devices so opening one simulator never stalls on the other platform. */
    protected async currentDeviceOnPlatform(fallback: QaapDevice): Promise<QaapDevice> {
        const key = deviceKey(fallback);
        if (fallback.hostId !== QAAP_DEVICE_LOCAL_HOST_ID && this.ssh) {
            const host = await this.ssh.getHost(fallback.hostId);
            if (!host) {
                return fallback;
            }
            const probed = await this.ssh.inventoryHost(host);
            for (const device of probed.devices) {
                this.knownDevices.set(deviceKey(device), device);
            }
            return probed.devices.find(candidate => deviceKey(candidate) === key) ?? fallback;
        }
        const devices = fallback.platform === 'ios' ? await this.ios.list() : await this.android.list();
        for (const device of devices) {
            this.knownDevices.set(deviceKey(device), device);
        }
        return devices.find(candidate => deviceKey(candidate) === key) ?? fallback;
    }

    /** The device as it is now (fresh inventory), or `fallback` when the inventory does not list it. */
    protected async currentDevice(key: string, fallback: QaapDevice): Promise<QaapDevice> {
        const inventory = await this.inventory();
        return inventory.devices.find(candidate => deviceKey(candidate) === key) ?? fallback;
    }

    protected async recordLedger(device: QaapDevice, serial: string | undefined, emulatorPid: number | undefined): Promise<void> {
        try {
            await this.ledger.add(QaapDeviceLedger.ownEntry({
                platform: device.platform,
                deviceId: device.id,
                serial,
                emulatorPid,
                ownedByQaaq: device.ownedByQaaq
            }));
        } catch (error) {
            console.warn('[qaap] Could not record a booted device in the ledger:', error);
        }
    }

    /**
     * Ends the given sessions. A device left without sessions is released (agent-device session closed) and shut
     * down when Qaaq booted it or the caller asked for it.
     */
    protected async closeSessions(
        targets: readonly QaapDeviceSessionRecord[],
        options: { shutdown: boolean; agent?: boolean }
    ): Promise<QaapDeviceCloseResponse> {
        const closed: string[] = [];
        const shutDown: string[] = [];
        const touched = new Map<string, QaapDevice>();
        for (const session of targets) {
            this.sessions.delete(sessionKey(session.conversationId, deviceKey(session.device)));
            closed.push(session.sessionId);
            touched.set(deviceKey(session.device), session.device);
        }
        for (const [key, device] of touched) {
            await this.withDeviceLock(key, async () => {
                if (this.hasSessionsOnDevice(key)) {
                    return;
                }
                this.closeNativeResources(key, device);
                const booted = this.bootedByQaaq.get(key);
                // The agent's own `open <app>` may have created the agent-device session without Qaaq knowing: release it
                // whenever the last Qaaq session on the device ends (best effort, a no-op when there is none).
                this.agentSessionOpen.delete(key);
                if (this.cli.isAvailable()) {
                    await this.serializeAgentDevice(key, () => this.cli.closeSession(device));
                }
                // An agent may shut a device down only when Qaaq booted it or created it. Never one that was already running.
                const explicitUserShutdown = options.shutdown && options.agent !== true;
                const shutdownAllowed = options.shutdown
                    && (options.agent !== true || booted !== undefined || device.ownedByQaaq);
                if (this.alreadyRunning.has(key) && !explicitUserShutdown) {
                    return;
                }
                if (booted !== undefined || shutdownAllowed) {
                    try {
                        if (await this.stopDevice(device, { ...booted, ledgerBooted: booted !== undefined || shutdownAllowed })) {
                            shutDown.push(device.id);
                            this.knownDevices.set(key, { ...device, booted: false, serial: undefined });
                        }
                    } finally {
                        this.bootedByQaaq.delete(key);
                        this.alreadyRunning.delete(key);
                    }
                }
            });
        }
        return { closed, shutDown };
    }

    /**
     * Shuts one device down. Returns false when nothing was stopped (Android emulator not ours and not allowed).
     * `ledgerBooted` means the caller is allowed to stop it: Qaaq booted it, or the caller asked explicitly.
     */
    protected async stopDevice(device: QaapDevice, options: { serial?: string; pid?: number; ledgerBooted?: boolean }): Promise<boolean> {
        if (device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID) {
            if (!device.ownedByQaaq && options.ledgerBooted !== true) {
                return false;
            }
            const host = await this.ssh?.getHost(device.hostId);
            if (!host || !this.ssh) {
                return false;
            }
            const stopped = await this.ssh.shutdown(host, device);
            if (stopped) {
                this.bootedByQaaq.delete(deviceKey(device));
            }
            return stopped;
        }
        if (device.platform === 'ios') {
            // A simulator Qaaq neither created nor booted is never shut down, unless the caller is the user (who asks for it).
            if (!device.ownedByQaaq && options.ledgerBooted !== true) {
                return false;
            }
            await this.ios.shutdown(device.id);
        } else {
            const serial = device.serial ?? options.serial;
            if (serial === undefined) {
                return false;
            }
            const stopped = await this.android.shutdown(serial, {
                token: this.instanceToken,
                ledgerBooted: options.ledgerBooted === true,
                pid: options.pid
            });
            if (!stopped) {
                return false;
            }
        }
        await this.ledger.remove(device.platform, device.id).catch(() => undefined);
        this.bootedByQaaq.delete(deviceKey(device));
        return true;
    }

    protected async inventory(hostFilter?: string): Promise<{ hosts: QaapDeviceHost[]; platforms: QaapDevicePlatformStatus[]; devices: QaapDevice[] }> {
        const hosts: QaapDeviceHost[] = [];
        const devices: QaapDevice[] = [];
        let localPlatforms: QaapDevicePlatformStatus[] = [];

        if (hostFilter === undefined || hostFilter === QAAP_DEVICE_LOCAL_HOST_ID) {
            const [iosStatus, androidStatus] = await Promise.all([this.ios.status(), this.android.status()]);
            localPlatforms = [iosStatus, androidStatus];
            const [iosDevices, androidDevices] = await Promise.all([
                iosStatus.available ? this.ios.list() : Promise.resolve([]),
                androidStatus.available ? this.android.list() : Promise.resolve([])
            ]);
            hosts.push({ id: QAAP_DEVICE_LOCAL_HOST_ID, label: 'This computer', kind: 'local', platforms: localPlatforms });
            devices.push(...iosDevices, ...androidDevices);
        }

        if (this.ssh && hostFilter !== QAAP_DEVICE_LOCAL_HOST_ID) {
            const sshConfigs = await this.ssh.listHosts();
            const matching = hostFilter === undefined ? sshConfigs : sshConfigs.filter(config => config.id === hostFilter);
            const remoteResults = await Promise.all(matching.map(config => this.ssh!.inventoryHost(config)));
            for (const remote of remoteResults) {
                hosts.push(remote.host);
                devices.push(...remote.devices);
            }
        }

        for (const device of devices) {
            this.knownDevices.set(deviceKey(device), device);
        }
        return { hosts, platforms: localPlatforms, devices };
    }

    // ---- agent-device -----------------------------------------------------

    /**
     * agent-device calls for one device run one at a time: concurrent CLI calls race the daemon's registration
     * ("Daemon registration busy") and agent-device runs mutations serially anyway.
     */
    /** Device keys whose queue slot the current async call already holds (a flow runs its native steps inside it). */
    protected readonly heldAgentDeviceKeys = new AsyncLocalStorage<ReadonlySet<string>>();

    protected serializeAgentDevice<T>(key: string, task: () => Promise<T>): Promise<T> {
        const held = this.heldAgentDeviceKeys.getStore();
        if (held?.has(key)) {
            return task();
        }
        const holding = (): Promise<T> => this.heldAgentDeviceKeys.run(new Set([...(held ?? []), key]), task);
        const previous = this.agentDeviceQueues.get(key) ?? Promise.resolve();
        const next = previous.then(holding, holding);
        const settled = next.then(() => undefined, () => undefined);
        this.agentDeviceQueues.set(key, settled);
        void settled.then(() => {
            if (this.agentDeviceQueues.get(key) === settled) {
                this.agentDeviceQueues.delete(key);
            }
        });
        return next;
    }

    /** Opens the agent-device session of a device with no app (`open --no-snapshot`), for panel input. False on failure. */
    protected async ensureAgentSession(device: QaapDevice, timeoutMs: number = AGENT_OPEN_TIMEOUT_MS): Promise<boolean> {
        const key = deviceKey(device);
        if (this.agentSessionOpen.has(key)) {
            return true;
        }
        try {
            const result = await this.cli.run(device, ['open', '--no-snapshot'], undefined, timeoutMs);
            if (result.exitCode !== 0) {
                if (/Session already active/i.test(`${result.stdout}\n${result.stderr}`)) {
                    this.agentSessionOpen.add(key);
                    return true;
                }
                console.warn(`[qaap] agent-device open failed for ${device.id}: ${result.stderr || result.stdout}`);
                return false;
            }
            this.agentSessionOpen.add(key);
            return true;
        } catch (error) {
            console.warn(`[qaap] agent-device open failed for ${device.id}:`, error);
            return false;
        }
    }

    protected async runAgentDevice(device: QaapDevice, args: string[]): Promise<void> {
        if (!this.cli.isAvailable()) {
            throw new QaapDeviceError('unavailable', 'Input needs agent-device, which is not available in this build: the device is view only.');
        }
        const key = deviceKey(device);
        const result = await this.serializeAgentDevice(key, async () => {
            // Try first: the agent's own `open <app>` usually holds the session already. Open one only when there is none.
            const first = await this.cli.run(device, args, undefined);
            if (first.exitCode === 0 || !/SESSION_NOT_FOUND/.test(`${first.stdout}\n${first.stderr}`)) {
                return first;
            }
            this.agentSessionOpen.delete(key);
            if (!(await this.ensureAgentSession(device))) {
                throw new QaapDeviceError('failed', 'The agent-device session for this device could not be opened.');
            }
            return this.cli.run(device, args, undefined);
        });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', humanizeAgentDeviceError(args[0] ?? 'action', result.stderr || result.stdout));
        }
    }

    protected safeCommand(device: QaapDevice): string | undefined {
        try {
            return this.cli.buildCommand(device);
        } catch {
            return undefined;
        }
    }

    // ---- native bridge + frames -------------------------------------------

    protected closeNativeResources(key: string, device: QaapDevice): void {
        const iosNative = this.iosNativeSessions.get(key);
        if (iosNative) {
            this.iosNativeSessions.delete(key);
            iosNative.close();
        }
        const androidTranscoder = this.androidTranscoders.get(key);
        if (androidTranscoder) {
            this.androidTranscoders.delete(key);
            androidTranscoder.close();
        }
        this.stopAndroidH264Stream(key);
        if (device.hostId === QAAP_DEVICE_LOCAL_HOST_ID && device.platform === 'android' && device.serial) {
            this.android.closeInputSession?.(device.serial);
        }
        this.lastFrames.delete(key);
        this.iosLandscape.delete(key);
    }

    protected stopAndroidH264Stream(key: string): void {
        const producer = this.androidH264Producers.get(key);
        if (producer) {
            this.androidH264Producers.delete(key);
            try {
                if (!producer.killed && producer.exitCode === null) {
                    producer.kill('SIGTERM');
                }
            } catch {
                // Ignore already-exited producer.
            }
        }
        const decoder = this.androidH264Decoders.get(key);
        if (decoder) {
            this.androidH264Decoders.delete(key);
            decoder.close();
        }
    }

    /**
     * Streams an Android emulator continuously at ~27-30 FPS by piping `adb exec-out screenrecord --output-format=h264`
     * into the macOS VideoToolbox H.264->JPEG bridge. Returns when all listeners unsubscribe or when H.264 fails
     * (in which case a cooldown is set and the caller falls back to the polling loop).
     */
    protected async runAndroidH264FastPath(key: string, loop: QaapDeviceFrameLoop, device: QaapDevice): Promise<boolean> {
        if (!this.nativeBridge?.isSupported() || typeof this.nativeBridge.openAndroidH264Session !== 'function') {
            return false;
        }
        if ((this.androidH264CooldownUntil.get(key) ?? 0) > Date.now()) {
            return false;
        }
        const isRemote = device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID;
        if (!isRemote && typeof this.android.spawnH264Stream !== 'function') {
            return false;
        }
        if (isRemote && !this.ssh) {
            return false;
        }
        const serial = device.serial;
        if (!serial) {
            return false;
        }

        // Capture one initial frame + real display dimensions so a static screen shows immediately and tap coordinates
        // always map to the real Android display resolution (not the downscaled H.264 stream dimensions).
        let displaySize = this.frameSizes.get(key);
        if (!displaySize) {
            try {
                displaySize = isRemote
                    ? await this.ssh!.screenSize(await this.requireSshHost(device.hostId), serial)
                    : await this.android.screenSize?.(serial);
                if (displaySize) {
                    this.frameSizes.set(key, displaySize);
                }
            } catch {
                // Non-fatal; initial frame below will also populate frameSizes.
            }
        }
        if (!this.lastFrames.has(key) && loop.listeners.size > 0) {
            try {
                const initial = await this.captureFrame(device);
                const size = readImageSize(initial.data);
                if (size && !displaySize) {
                    displaySize = size;
                    this.frameSizes.set(key, size);
                }
                const delivered: QaapDeviceFrame = { ...initial, width: size?.width, height: size?.height };
                this.lastFrames.set(key, delivered);
                for (const listener of [...loop.listeners.keys()]) {
                    await Promise.resolve(listener(delivered)).catch(error => console.warn('[qaap] A frame listener failed:', error));
                }
            } catch {
                // Continue into H.264 stream.
            }
        }
        if (loop.listeners.size === 0) {
            return true;
        }

        const decoder = await this.nativeBridge.openAndroidH264Session({ maxEdge: 960, quality: 75, maxFps: 30 });
        if (!decoder || !decoder.isAlive()) {
            return false;
        }
        this.androidH264Decoders.set(key, decoder);

        let rapidExits = 0;
        let receivedAnyFrame = false;
        decoder.onFrame(nativeFrame => {
            receivedAnyFrame = true;
            const frame: QaapDeviceFrame = {
                data: nativeFrame.data,
                mimeType: 'image/jpeg',
                width: nativeFrame.width,
                height: nativeFrame.height
            };
            this.lastFrames.set(key, frame);
            if (loop.listeners.size === 0) {
                return;
            }
            for (const listener of [...loop.listeners.keys()]) {
                Promise.resolve(listener(frame)).catch(error => console.warn('[qaap] A frame listener failed:', error));
            }
        });

        try {
            while (loop.listeners.size > 0 && decoder.isAlive()) {
                const startedAt = Date.now();
                let producer: ChildProcess;
                try {
                    producer = isRemote
                        ? await this.ssh!.spawnAndroidH264Stream(await this.requireSshHost(device.hostId), serial, {
                            width: displaySize?.width,
                            height: displaySize?.height,
                            maxEdge: 960
                        })
                        : this.android.spawnH264Stream(serial, {
                            width: displaySize?.width,
                            height: displaySize?.height,
                            maxEdge: 960
                        });
                } catch {
                    this.androidH264CooldownUntil.set(key, Date.now() + NATIVE_FAILURE_COOLDOWN_MS);
                    return false;
                }
                this.androidH264Producers.set(key, producer);

                let sawData = false;
                const exitCode = await new Promise<number | null>(resolve => {
                    let settled = false;
                    const finish = (code: number | null): void => {
                        if (!settled) {
                            settled = true;
                            loop.stopNativeWait = undefined;
                            resolve(code);
                        }
                    };
                    loop.stopNativeWait = () => {
                        try {
                            if (!producer.killed && producer.exitCode === null) {
                                producer.kill('SIGTERM');
                            }
                        } catch {
                            // Ignore already-exited producer.
                        }
                        finish(0);
                    };
                    producer.stdout?.on('data', (chunk: Buffer) => {
                        sawData = true;
                        if (!decoder.writeChunk(chunk)) {
                            finish(1);
                        }
                    });
                    producer.stderr?.on('data', () => undefined);
                    decoder.onExit(() => finish(1));
                    producer.once('exit', code => finish(code));
                    producer.once('error', () => finish(1));
                    if (loop.listeners.size === 0) {
                        loop.stopNativeWait();
                    }
                });

                if (this.androidH264Producers.get(key) === producer) {
                    this.androidH264Producers.delete(key);
                }
                if (loop.listeners.size === 0) {
                    return true;
                }
                const ranMs = Date.now() - startedAt;
                if (exitCode !== 0 || (!sawData && ranMs < 5_000)) {
                    rapidExits++;
                } else if (ranMs < 2_000) {
                    rapidExits++;
                } else {
                    rapidExits = 0;
                }
                if (rapidExits >= 3 || (!receivedAnyFrame && exitCode !== 0)) {
                    console.warn(`[qaap] Android H.264 stream failed for ${key} (exit=${exitCode}); falling back to polling. Decoder stderr: ${decoder.stderrTail() || '(empty)'}`);
                    this.androidH264CooldownUntil.set(key, Date.now() + NATIVE_FAILURE_COOLDOWN_MS);
                    return false;
                }
                // Seamless respawn after Android's 180 s screenrecord cap.
            }
            return loop.listeners.size === 0;
        } finally {
            this.stopAndroidH264Stream(key);
        }
    }

    protected async ensureIosNativeSession(key: string, device: QaapDevice): Promise<QaapIosNativeSession | undefined> {
        if (device.platform !== 'ios' || !device.booted || !this.nativeBridge?.isSupported()) {
            return undefined;
        }
        const existing = this.iosNativeSessions.get(key);
        if (existing?.isAlive()) {
            return existing;
        }
        if ((this.iosNativeCooldownUntil.get(key) ?? 0) > Date.now()) {
            return undefined;
        }
        const inFlight = this.iosNativeStarting.get(key);
        if (inFlight) {
            return inFlight;
        }
        const promise = this.nativeBridge.openIosSession(device.id, { fps: 30, maxEdge: 960, quality: 75 })
            .then(session => {
                if (!session) {
                    return undefined;
                }
                this.iosNativeSessions.set(key, session);
                if (this.iosLandscape.get(key) === true) {
                    session.setOrientation?.(true);
                }
                session.onFrame(nativeFrame => {
                    this.iosNativeFramed.add(session);
                    const frame: QaapDeviceFrame = {
                        data: nativeFrame.data,
                        mimeType: 'image/jpeg',
                        width: nativeFrame.width,
                        height: nativeFrame.height
                    };
                    if (nativeFrame.width > 0 && nativeFrame.height > 0) {
                        this.frameSizes.set(key, { width: nativeFrame.width, height: nativeFrame.height });
                    }
                    this.lastFrames.set(key, frame);
                    const activeLoop = this.frameLoops.get(key);
                    if (!activeLoop || activeLoop.listeners.size === 0) {
                        return;
                    }
                    for (const listener of [...activeLoop.listeners.keys()]) {
                        Promise.resolve(listener(frame)).catch(error => console.warn('[qaap] A frame listener failed:', error));
                    }
                });
                session.onExit(() => {
                    // Still registered here means the helper died on its own (not closed by Qaaq).
                    if (this.iosNativeSessions.get(key) === session) {
                        this.iosNativeSessions.delete(key);
                        if (!this.iosNativeFramed.has(session)) {
                            this.failIosNativeSession(key, session, 'exited before it produced a frame');
                        }
                    }
                    this.frameLoops.get(key)?.stopNativeWait?.();
                });
                const hasViewers = (this.frameLoops.get(key)?.listeners.size ?? 0) > 0;
                if (!hasViewers) {
                    session.setPaused(true);
                }
                return session;
            })
            .catch(() => undefined)
            .finally(() => {
                if (this.iosNativeStarting.get(key) === promise) {
                    this.iosNativeStarting.delete(key);
                }
            });
        this.iosNativeStarting.set(key, promise);
        return promise;
    }

    /**
     * Gives up on a native iOS session that did not deliver a frame: logs why (with the helper's stderr), starts the
     * cooldown and kills it. The caller's frame loop then continues on the simctl screenshot path.
     */
    protected failIosNativeSession(key: string, session: QaapIosNativeSession, reason: string): void {
        console.warn(`[qaap] Native iOS bridge ${reason}; using simctl screenshots for ${key}. Helper stderr: ${session.stderrTail() || '(empty)'}`);
        this.iosNativeCooldownUntil.set(key, Date.now() + NATIVE_FAILURE_COOLDOWN_MS);
        if (this.iosNativeSessions.get(key) === session) {
            this.iosNativeSessions.delete(key);
        }
        session.close();
    }

    /** Kills a native session that has not produced a frame within the first-frame timeout after it was resumed. */
    protected armIosFirstFrameWatchdog(key: string, session: QaapIosNativeSession): void {
        const timer = setTimeout(() => {
            if (!this.iosNativeFramed.has(session) && session.isAlive()) {
                this.failIosNativeSession(key, session, `gave no frame within ${this.nativeFirstFrameTimeoutMs} ms`);
            }
        }, this.nativeFirstFrameTimeoutMs);
        session.onExit(() => clearTimeout(timer));
    }

    protected async ensureAndroidTranscoder(key: string): Promise<QaapAndroidNativeTranscoder | undefined> {
        if (!this.nativeBridge?.isSupported()) {
            return undefined;
        }
        const existing = this.androidTranscoders.get(key);
        if (existing?.isAlive()) {
            return existing;
        }
        const created = await this.nativeBridge.openAndroidTranscoder({ maxEdge: 960, quality: 75 });
        if (created) {
            this.androidTranscoders.set(key, created);
        }
        return created;
    }

    protected async runFrameLoop(key: string, loop: QaapDeviceFrameLoop): Promise<void> {
        let failures = 0;
        let gaveUp = false;
        let previousHash: number | undefined;
        let previous: Buffer | undefined;
        try {
            // Fast path on macOS iOS: stay attached to the persistent CoreSimulator IOSurface bridge (30 FPS, ~3 ms/frame).
            const initialDevice = this.knownDevices.get(key);
            if (initialDevice?.hostId === QAAP_DEVICE_LOCAL_HOST_ID && initialDevice.platform === 'ios' && initialDevice.booted && this.nativeBridge?.isSupported()) {
                const native = await this.ensureIosNativeSession(key, initialDevice);
                if (native?.isAlive() && loop.listeners.size > 0) {
                    native.setPaused(false);
                    this.armIosFirstFrameWatchdog(key, native);
                    await new Promise<void>(resolve => {
                        let done = false;
                        const finish = (): void => {
                            if (!done) {
                                done = true;
                                loop.stopNativeWait = undefined;
                                resolve();
                            }
                        };
                        loop.stopNativeWait = finish;
                        native.onExit(finish);
                        if (!native.isAlive() || loop.listeners.size === 0) {
                            finish();
                        }
                    });
                    if (loop.listeners.size === 0) {
                        return;
                    }
                }
            }
            // Fast path on macOS Android (local & SSH): continuous H.264 screenrecord -> VideoToolbox (~27-30 FPS).
            if (initialDevice?.platform === 'android' && initialDevice.booted && this.nativeBridge?.isSupported()) {
                const finishedCleanly = await this.runAndroidH264FastPath(key, loop, initialDevice);
                if (finishedCleanly || loop.listeners.size === 0) {
                    return;
                }
            }

            while (loop.listeners.size > 0) {
                const started = Date.now();
                let fastAndroid = false;
                try {
                    // Resolved on every capture: the device may have been booted, got a new serial or shut down since subscribe.
                    const device = this.knownDevices.get(key);
                    if (!device?.booted) {
                        throw new QaapDeviceError('not-found', 'The device is not running.');
                    }
                    const captured = await this.captureLiveFrame(key, device, previousHash);
                    fastAndroid = captured.fastAndroid;
                    failures = 0;
                    if (!captured.unchanged && captured.frame) {
                        const frame = captured.frame;
                        previousHash = captured.rawHash;
                        if (captured.rawHash !== undefined || !previous || !previous.equals(frame.data)) {
                            previous = captured.rawHash === undefined ? frame.data : undefined;
                            const size = frame.width && frame.height
                                ? { width: frame.width, height: frame.height }
                                : readImageSize(frame.data);
                            if (size) {
                                this.frameSizes.set(key, size);
                            }
                            const delivered: QaapDeviceFrame = { ...frame, width: size?.width, height: size?.height };
                            this.lastFrames.set(key, delivered);
                            for (const listener of [...loop.listeners.keys()]) {
                                try {
                                    await listener(delivered);
                                } catch (error) {
                                    console.warn('[qaap] A frame listener failed:', error);
                                }
                            }
                        }
                    }
                } catch {
                    failures++;
                    if (failures >= MAX_FRAME_FAILURES) {
                        gaveUp = true;
                        break;
                    }
                }
                const interval = key.startsWith('ios:')
                    ? IOS_FRAME_INTERVAL_MS
                    : (fastAndroid ? ANDROID_FAST_FRAME_INTERVAL_MS : ANDROID_FRAME_INTERVAL_MS);
                const wait = interval - (Date.now() - started);
                if (wait > 0 && loop.listeners.size > 0) {
                    await this.sleepInterruptible(loop, wait);
                }
            }
        } finally {
            loop.running = false;
            loop.wake = undefined;
            loop.stopNativeWait = undefined;
            if (gaveUp) {
                this.endFrameListeners(loop);
            }
            if (loop.listeners.size === 0 && this.frameLoops.get(key) === loop) {
                this.frameLoops.delete(key);
            }
        }
    }

    protected sleepInterruptible(loop: QaapDeviceFrameLoop, ms: number): Promise<void> {
        return new Promise<void>(resolve => {
            const timer = setTimeout(() => {
                loop.wake = undefined;
                resolve();
            }, ms);
            loop.wake = () => {
                clearTimeout(timer);
                loop.wake = undefined;
                resolve();
            };
        });
    }

    /** Fast live capture: host emulator framebuffer on Android (~15 FPS, shows FLAG_SECURE/lockscreen), fallback to raw+JPEG or PNG. */
    protected async captureLiveFrame(
        key: string,
        device: QaapDevice,
        previousHash: number | undefined
    ): Promise<{ frame?: QaapDeviceFrame; rawHash?: number; unchanged: boolean; fastAndroid: boolean }> {
        if (device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID) {
            const frame = await this.captureFrame(device);
            return { frame, unchanged: false, fastAndroid: false };
        }
        if (device.platform === 'android' && typeof this.android.screenshotHost === 'function') {
            const hostImage = await this.android.screenshotHost(this.requireSerial(device));
            if (hostImage) {
                return {
                    frame: { data: hostImage, mimeType: 'image/png' },
                    unchanged: false,
                    fastAndroid: true
                };
            }
        }
        if (device.platform === 'android' && this.nativeBridge?.isSupported() && typeof this.android.screenshotRaw === 'function') {
            const transcoder = await this.ensureAndroidTranscoder(key);
            if (transcoder?.isAlive()) {
                try {
                    const raw = await this.android.screenshotRaw(this.requireSerial(device));
                    const rawHash = sampleBufferHash(raw);
                    if (previousHash !== undefined && rawHash === previousHash) {
                        return { rawHash, unchanged: true, fastAndroid: true };
                    }
                    const encoded = await transcoder.transcode(raw);
                    if (encoded) {
                        return {
                            frame: { data: encoded.data, mimeType: 'image/jpeg', width: encoded.width, height: encoded.height },
                            rawHash,
                            unchanged: false,
                            fastAndroid: true
                        };
                    }
                } catch {
                    // Fall back to standard screencap -p below.
                }
            }
        }
        const frame = await this.captureFrame(device);
        return { frame, unchanged: false, fastAndroid: false };
    }

    /** Fast capture for live frames: JPEG on iOS, PNG on Android. */
    protected async captureFrame(device: QaapDevice): Promise<QaapDeviceFrame> {
        if (device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID) {
            const host = await this.requireSshHost(device.hostId);
            return this.ssh!.screenshot(host, device, device.platform === 'ios' ? 'jpeg' : 'png');
        }
        if (device.platform === 'ios') {
            return { data: await this.ios.screenshot(device.id, 'jpeg'), mimeType: 'image/jpeg' };
        }
        return { data: await this.android.screenshot(this.requireSerial(device)), mimeType: 'image/png' };
    }

    protected async captureStill(device: QaapDevice): Promise<{ data: Buffer; mimeType: 'image/png' | 'image/jpeg' }> {
        if (device.hostId !== QAAP_DEVICE_LOCAL_HOST_ID) {
            const host = await this.requireSshHost(device.hostId);
            return this.ssh!.screenshot(host, device, 'png');
        }
        if (device.platform === 'ios') {
            return { data: await this.ios.screenshot(device.id, 'png'), mimeType: 'image/png' };
        }
        return { data: await this.android.screenshot(this.requireSerial(device)), mimeType: 'image/png' };
    }

    protected async resizeStill(
        device: QaapDevice,
        raw: { data: Buffer; mimeType: 'image/png' | 'image/jpeg' },
        maxEdge: number
    ): Promise<{ data: Buffer; mimeType: 'image/png' | 'image/jpeg' }> {
        return device.platform === 'ios'
            ? this.ios.resize(raw.data, raw.mimeType, maxEdge)
            : this.android.resize(raw.data, maxEdge);
    }

    protected async frameSize(device: QaapDevice): Promise<{ width: number; height: number }> {
        const cached = this.frameSizes.get(deviceKey(device));
        if (cached) {
            return cached;
        }
        const frame = await this.captureFrame(device);
        const size = readImageSize(frame.data);
        if (!size) {
            throw new QaapDeviceError('failed', 'The device screen could not be read.');
        }
        this.frameSizes.set(deviceKey(device), size);
        return size;
    }

    // ---- sessions and checks ---------------------------------------------

    protected createSession(conversationId: string, device: QaapDevice): QaapDeviceSessionRecord {
        const session: QaapDeviceSessionRecord = { sessionId: randomUUID(), conversationId, openedAt: Date.now(), device };
        this.sessions.set(sessionKey(conversationId, deviceKey(device)), session);
        return session;
    }

    protected hasSessionsOnDevice(key: string): boolean {
        for (const session of this.sessions.values()) {
            if (deviceKey(session.device) === key) {
                return true;
            }
        }
        return false;
    }

    protected otherConversationsHold(conversationId: string, key: string): boolean {
        for (const session of this.sessions.values()) {
            if (session.conversationId !== conversationId && deviceKey(session.device) === key) {
                return true;
            }
        }
        return false;
    }

    /**
     * The session a call acts on. The agent sees its own conversation's sessions; the panel (kind user) sees all.
     * Without a deviceId exactly one device must be open.
     */
    protected findSession(caller: QaapDeviceCaller, deviceId: string | undefined, hostId?: string): QaapDeviceSessionRecord {
        const candidates = [...this.sessions.values()].filter(session =>
            (caller.kind === 'user' || session.conversationId === caller.conversationId)
            && (deviceId === undefined || session.device.id === deviceId)
            && (hostId === undefined || session.device.hostId === hostId)
        );
        if (candidates.length === 0) {
            throw new QaapDeviceError('not-found', 'No device is open in this conversation. Call device_open first.');
        }
        const devices = new Set(candidates.map(session => deviceKey(session.device)));
        if (devices.size > 1) {
            throw new QaapDeviceError('invalid', 'Several devices are open: pass deviceId.');
        }
        return candidates[0];
    }

    /**
     * Resolves a device for `device_flow`: reuses this conversation's open session, else attaches to a unique
     * Device-panel session the user already opened (0 ms, no reboot), else auto-opens a device right inside the flow
     * so an entire journey completes in one turn.
     */
    protected async resolveOrOpenDeviceForFlow(
        caller: QaapDeviceCaller,
        request: QaapDeviceFlowRequest
    ): Promise<QaapDevice> {
        const matched = this.findMatchingSession(caller, request.deviceId, request.platform);
        if (matched) {
            return matched.device;
        }
        const panelDevice = this.findPanelDevice(request.deviceId, request.platform);
        if (panelDevice) {
            const key = deviceKey(panelDevice);
            if (!this.sessions.has(sessionKey(caller.conversationId, key))) {
                this.createSession(caller.conversationId, panelDevice);
            }
            return panelDevice;
        }
        const opened = await this.open(caller, {
            hostId: request.hostId,
            deviceId: request.deviceId,
            platform: request.platform
        });
        return opened.device;
    }

    /**
     * Read-only device lookup for `device_find`: checks this conversation's open session, else inspects a unique
     * Device-panel session the user already opened without mutating sessions.
     */
    protected resolveDeviceForFind(caller: QaapDeviceCaller, request: QaapDeviceFindRequest): QaapDevice {
        const matched = this.findMatchingSession(caller, request.deviceId, request.platform);
        if (matched) {
            return matched.device;
        }
        const panelDevice = this.findPanelDevice(request.deviceId, request.platform);
        if (panelDevice) {
            return panelDevice;
        }
        throw new QaapDeviceError('not-found', 'No device is open. Call device_flow (it auto-opens a device) or open one in the Device panel.');
    }

    protected findMatchingSession(
        caller: QaapDeviceCaller,
        deviceId: string | undefined,
        platform: QaapDevicePlatform | undefined
    ): QaapDeviceSessionRecord | undefined {
        const candidates = [...this.sessions.values()].filter(session =>
            (caller.kind === 'user' || session.conversationId === caller.conversationId)
            && (deviceId === undefined || session.device.id === deviceId)
            && (platform === undefined || session.device.platform === platform)
        );
        if (candidates.length === 0) {
            return undefined;
        }
        const devices = new Set(candidates.map(session => deviceKey(session.device)));
        if (devices.size > 1) {
            throw new QaapDeviceError('invalid', 'Several devices are open: pass deviceId or platform.');
        }
        return candidates[0];
    }

    protected findPanelDevice(deviceId: string | undefined, platform: QaapDevicePlatform | undefined): QaapDevice | undefined {
        const panelCandidates = [...this.sessions.values()].filter(session =>
            session.conversationId === QAAP_DEVICE_PANEL_CONVERSATION_ID
            && (deviceId === undefined || session.device.id === deviceId)
            && (platform === undefined || session.device.platform === platform)
        );
        if (panelCandidates.length === 0) {
            return undefined;
        }
        const devices = new Set(panelCandidates.map(session => deviceKey(session.device)));
        if (devices.size > 1) {
            throw new QaapDeviceError('invalid', 'Several devices are open in the Device panel: pass deviceId or platform.');
        }
        return panelCandidates[0].device;
    }

    protected sessionInfos(caller: QaapDeviceCaller): QaapDeviceSessionInfo[] {
        return [...this.sessions.values()]
            .filter(session => caller.kind === 'user' || session.conversationId === caller.conversationId)
            .map(session => this.sessionInfo(session, session.device));
    }

    protected sessionInfo(session: QaapDeviceSessionRecord, device: QaapDevice): QaapDeviceSessionInfo {
        return {
            sessionId: session.sessionId,
            conversationId: session.conversationId,
            hostId: device.hostId || QAAP_DEVICE_LOCAL_HOST_ID,
            deviceId: device.id,
            platform: device.platform,
            name: device.name,
            ...(device.serial ? { serial: device.serial } : {}),
            bootedByQaaq: this.bootedByQaaq.has(deviceKey(device)),
            openedAt: session.openedAt
        };
    }

    protected knownDeviceById(deviceId: string, hostId?: string): QaapDevice | undefined {
        for (const device of this.knownDevices.values()) {
            if (device.id === deviceId && (hostId === undefined || device.hostId === hostId)) {
                return device;
            }
        }
        return undefined;
    }

    protected resolveMaxEdge(caller: QaapDeviceCaller, requested: number | undefined): number | undefined {
        if (requested !== undefined) {
            if (!Number.isInteger(requested) || requested < 64 || requested > 4000) {
                throw new QaapDeviceError('invalid', 'maxEdge must be an integer between 64 and 4000.');
            }
            return requested;
        }
        return caller.kind === 'agent' ? QAAP_AGENT_SCREENSHOT_MAX_EDGE : undefined;
    }

    protected requireEnabled(): void {
        if (!this.isEnabled()) {
            throw new QaapDeviceError('disabled', 'Device support runs only in the desktop app.');
        }
    }

    protected requireNotReadOnly(caller: QaapDeviceCaller, operation: string): void {
        if (caller.readOnly === true) {
            throw new QaapDeviceError('forbidden', `${operation} is not available in a read-only turn. Use device_list or device_screenshot.`);
        }
    }

    protected async checkHost(hostId: string | undefined): Promise<QaapDeviceSshHostConfig | undefined> {
        if (hostId === undefined || hostId === QAAP_DEVICE_LOCAL_HOST_ID) {
            return undefined;
        }
        if (!isSafeDeviceHostId(hostId)) {
            throw new QaapDeviceError('invalid', 'Invalid device host id.');
        }
        const sshHost = await this.ssh?.getHost(hostId);
        if (!sshHost) {
            throw new QaapDeviceError('not-found', 'Unknown device host.');
        }
        return sshHost;
    }

    protected async requireSshHost(hostId: string): Promise<QaapDeviceSshHostConfig> {
        const host = await this.ssh?.getHost(hostId);
        if (!host || !this.ssh) {
            throw new QaapDeviceError('not-found', `Unknown SSH device host "${hostId}".`);
        }
        return host;
    }

    protected checkDeviceId(deviceId: string | undefined): void {
        if (deviceId !== undefined && !isSafeDeviceId(deviceId)) {
            throw new QaapDeviceError('invalid', 'deviceId is not a valid device id.');
        }
    }

    protected panelCaller(): QaapDeviceCaller {
        return { kind: 'user', conversationId: '' };
    }

    protected requireSerial(device: QaapDevice): string {
        if (!device.serial) {
            throw new QaapDeviceError('unavailable', `The Android emulator ${device.id} is not running.`);
        }
        return device.serial;
    }

    protected async withDeviceLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.locks.get(key) ?? Promise.resolve();
        const next = previous.then(operation, operation);
        const settled = next.catch(() => undefined);
        this.locks.set(key, settled);
        try {
            return await next;
        } finally {
            if (this.locks.get(key) === settled) {
                this.locks.delete(key);
            }
        }
    }
}

function isRecordLike(value: unknown): value is { data?: unknown } & Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deviceKey(device: Pick<QaapDevice, 'platform' | 'id'> & { readonly hostId?: string }): string {
    const hostId = device.hostId;
    if (!hostId || hostId === QAAP_DEVICE_LOCAL_HOST_ID) {
        return `${device.platform}:${device.id}`;
    }
    return `${hostId}:${device.platform}:${device.id}`;
}

function sessionKey(conversationId: string, key: string): string {
    return `${conversationId}\u0000${key}`;
}

/** Turns raw `agent-device` CLI failures into a short, human-readable message with no internal log paths. */
export function humanizeAgentDeviceError(command: string, raw: string): string {
    const text = raw.trim();
    if (/TEXT_INPUT_NOT_FOCUSED|No focused text input/i.test(text)) {
        return nls.localize('qaap/devices/error/noFocusedInput', 'Tap a text field on the device before typing.');
    }
    if (/SESSION_NOT_FOUND|NO_SESSION/i.test(text)) {
        return nls.localize('qaap/devices/error/sessionExpired', 'The device session expired. Reopen the device and try again.');
    }
    if (/DEVICE_OFFLINE|NOT_BOOTED/i.test(text)) {
        return nls.localize('qaap/devices/error/notResponding', 'The device is not responding. Try reopening it.');
    }
    if (/cannot dismiss this keyboard|UNSUPPORTED/i.test(text)) {
        return nls.localize('qaap/devices/error/unsupported', 'This action is not supported on the current screen.');
    }
    const cleaned = text
        .replace(/\s*Log:\s*\S+/gi, '')
        .replace(/\s*Next:\s*[\s\S]*$/i, '')
        .replace(/^Error\s*\([^)]+\):\s*/i, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned) {
        return nls.localize('qaap/devices/error/commandFailed', 'Could not run {0} on the device.', command);
    }
    return cleaned.length > 160 ? `${cleaned.slice(0, 157)}…` : cleaned;
}

/** Fast sampled FNV-1a hash (~0.05 ms on a 10 MB framebuffer) to skip encoding idle Android frames. */
function sampleBufferHash(buffer: Buffer): number {
    let hash = 2166136261;
    const len = buffer.length;
    const step = Math.max(4, Math.floor(len / 4096));
    for (let i = 0; i + 3 < len; i += step) {
        hash ^= buffer.readUInt32LE(i);
        hash = Math.imul(hash, 16777619);
    }
    hash ^= len;
    return hash >>> 0;
}
