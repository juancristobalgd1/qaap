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
import { inject, injectable } from '@theia/core/shared/inversify';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isQaapPublicMultiTenantRuntime } from '@theia/qaap-adapters/lib/common/qaap-backend-isolation';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import {
    QAAP_AGENT_DEVICE_MAX_ARGS,
    isSafeDeviceId,
    readImageSize
} from '../common/qaap-device-parsers';
import {
    QAAP_DEVICE_LOCAL_HOST_ID,
    QAAP_DEVICE_SCREENSHOT_ID_PATTERN,
    QaapDevice,
    QaapDeviceCaller,
    QaapDeviceCloseRequest,
    QaapDeviceCloseResponse,
    QaapDeviceConfigResponse,
    QaapDeviceError,
    QaapDeviceInputRequest,
    QaapDeviceListRequest,
    QaapDeviceListResponse,
    QaapDeviceOpenRequest,
    QaapDeviceOpenResponse,
    QaapDevicePlatform,
    QaapDevicePlatformStatus,
    QaapDeviceRunRequest,
    QaapDeviceRunResponse,
    QaapDeviceScreenshotRequest,
    QaapDeviceScreenshotResponse,
    QaapDeviceServiceApi,
    QaapDeviceSessionInfo,
    isQaapDevicesEnabled
} from '../common/qaap-device-protocol';
import { QaapAndroidEmulatorBackend } from './qaap-android-emulator-backend';
import { QaapAgentDeviceCli } from './qaap-agent-device-cli';
import { QaapDeviceLedger } from './qaap-device-ledger';
import { QaapIosSimulatorBackend } from './qaap-ios-simulator-backend';
import { terminateOwnedEmulatorsSync, terminateVerifiedEmulatorSync, withTimeout } from './qaap-device-process';

/** Longest edge an agent gets by default (tokens); the panel always gets full size. */
export const QAAP_AGENT_SCREENSHOT_MAX_EDGE = 1000;
/** Pause between iOS frames (simctl screenshot takes about 0.5 s warm). */
const IOS_FRAME_INTERVAL_MS = 400;
/** Pause between Android frames (screencap PNG is larger). */
const ANDROID_FRAME_INTERVAL_MS = 800;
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

    /** Written as `qaap.owner` on the emulators this process starts. */
    protected readonly instanceToken: string = randomUUID();

    protected readonly sessions = new Map<string, QaapDeviceSessionRecord>();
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
    /** Latest known device per device key (from inventory and sessions). */
    protected readonly knownDevices = new Map<string, QaapDevice>();
    protected readonly locks = new Map<string, Promise<unknown>>();
    protected readonly frameLoops = new Map<string, QaapDeviceFrameLoop>();
    protected readonly frameSizes = new Map<string, { width: number; height: number }>();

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
        this.checkHost(request.hostId);
        const open = this.sessionInfos(caller);
        if (request.sessionsOnly) {
            return { enabled: true, hosts: [], devices: [], open };
        }
        const inventory = await this.inventory();
        return {
            enabled: true,
            hosts: [{ id: QAAP_DEVICE_LOCAL_HOST_ID, label: 'This computer', platforms: inventory.platforms }],
            devices: inventory.devices,
            open
        };
    }

    async open(caller: QaapDeviceCaller, request: QaapDeviceOpenRequest): Promise<QaapDeviceOpenResponse> {
        this.requireEnabled();
        this.requireNotReadOnly(caller, 'device_open');
        this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        if (request.platform !== undefined && request.platform !== 'ios' && request.platform !== 'android') {
            throw new QaapDeviceError('invalid', 'platform must be "ios" or "android".');
        }
        const inventory = await this.inventory();
        const requested = await this.resolveOpenDevice(inventory.platforms, inventory.devices, request);
        const key = deviceKey(requested);
        return this.withDeviceLock(key, async () => {
            // Re-read the state under the lock: another open or an outside tool may have booted it since the inventory.
            let device = await this.currentDevice(key, requested);
            if (!device.booted) {
                device = await this.bootDevice(device);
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
            if (!this.cli.isAvailable()) {
                warnings.push('agent-device is not available in this build: device_run cannot drive it, and no command is returned.');
            }
            // No agent-device call here: the agent's first `device_run ["open", "<app>"]` creates the session (the first
            // one on a fresh install also builds agent-device's iOS runner, which takes minutes).
            return {
                session: this.sessionInfo(session, device),
                device,
                command: this.cli.isAvailable() ? this.safeCommand(device) : undefined,
                warning: warnings.length > 0 ? warnings.join(' ') : undefined
            };
        });
    }

    async run(caller: QaapDeviceCaller, request: QaapDeviceRunRequest): Promise<QaapDeviceRunResponse> {
        this.requireEnabled();
        this.requireNotReadOnly(caller, 'device_run');
        this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        if (!Array.isArray(request.args) || request.args.length === 0 || request.args.length > QAAP_AGENT_DEVICE_MAX_ARGS) {
            throw new QaapDeviceError('invalid', `args must have 1 to ${QAAP_AGENT_DEVICE_MAX_ARGS} items.`);
        }
        const session = this.findSession(caller, request.deviceId);
        const device = session.device;
        if (!this.cli.isAvailable()) {
            throw new QaapDeviceError('unavailable', 'agent-device is not available in this build.');
        }
        const key = deviceKey(device);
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

    async screenshot(caller: QaapDeviceCaller, request: QaapDeviceScreenshotRequest): Promise<QaapDeviceScreenshotResponse> {
        this.requireEnabled();
        this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        const maxEdge = this.resolveMaxEdge(caller, request.maxEdge);
        const device = this.findSession(caller, request.deviceId).device;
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

    async close(caller: QaapDeviceCaller, request: QaapDeviceCloseRequest): Promise<QaapDeviceCloseResponse> {
        this.requireEnabled();
        this.requireNotReadOnly(caller, 'device_close');
        this.checkHost(request.hostId);
        this.checkDeviceId(request.deviceId);
        const targets = [...this.sessions.values()].filter(session =>
            (caller.kind === 'user' || session.conversationId === caller.conversationId)
            && (request.deviceId === undefined || session.device.id === request.deviceId)
        );
        return this.closeSessions(targets, { shutdown: request.shutdown === true, agent: caller.kind === 'agent' });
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

    /** Startup: shut down Qaaq-owned devices whose booting process is gone; drop the other dead entries. */
    async onStart(): Promise<void> {
        if (!this.isEnabled()) {
            return;
        }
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
        //    All in parallel, each capped (device keys are `<platform>:<id>`; ids never contain a colon).
        const stepTwo = booted.map(([key]) => {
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

    /** Panel input: a tap at a normalized (0..1, top-left) point of the frame, or the Home button. */
    async input(request: QaapDeviceInputRequest): Promise<void> {
        this.requireEnabled();
        this.checkDeviceId(request.deviceId);
        const device = this.findSession(this.panelCaller(), request.deviceId).device;
        if (request.kind === 'home') {
            if (device.platform === 'ios') {
                await this.runAgentDevice(device, ['home']);
            } else {
                await this.android.home(this.requireSerial(device));
            }
            return;
        }
        if (!Number.isFinite(request.x) || !Number.isFinite(request.y) || request.x < 0 || request.x > 1 || request.y < 0 || request.y > 1) {
            throw new QaapDeviceError('invalid', 'x and y must be between 0 and 1.');
        }
        const size = await this.frameSize(device);
        const x = Math.round(request.x * size.width);
        const y = Math.round(request.y * size.height);
        if (device.platform === 'ios') {
            const scale = /ipad/i.test(device.name) ? IPAD_SCALE : IPHONE_SCALE;
            await this.runAgentDevice(device, ['press', String(Math.round(x / scale)), String(Math.round(y / scale))]);
        } else {
            await this.android.tap(this.requireSerial(device), x, y);
        }
    }

    /**
     * Live frames of a device for one listener. One capture loop per device runs while at least one listener is
     * subscribed. The next capture starts only after the previous frame was handed to every listener. When the loop
     * gives up after repeated failures, `onEnd` of every listener is called once (the HTTP stream ends there).
     */
    subscribeFrames(deviceId: string, listener: QaapDeviceFrameListener, onEnd?: () => void): Disposable {
        this.requireEnabled();
        this.checkDeviceId(deviceId);
        const device = this.knownDeviceById(deviceId);
        if (!device) {
            throw new QaapDeviceError('not-found', 'No device with that id on this computer.');
        }
        const key = deviceKey(device);
        let loop = this.frameLoops.get(key);
        if (!loop) {
            loop = { listeners: new Map(), running: false };
            this.frameLoops.set(key, loop);
        }
        const current = loop;
        current.listeners.set(listener, onEnd);
        if (!current.running) {
            current.running = true;
            this.runFrameLoop(key, current).catch(error => console.warn('[qaap] Frame loop stopped:', error));
        }
        return Disposable.create(() => {
            current.listeners.delete(listener);
        });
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
        request: QaapDeviceOpenRequest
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
        return platform === 'ios' ? this.ios.createOwned() : this.android.createOwned();
    }

    /**
     * Boots a device. Qaaq records it as booted by Qaaq (ledger included) only when this call started it. A device
     * that was already running (`alreadyRunning`) is used but never recorded and never shut down later. A failed boot
     * is cleaned up by the backend, which knows whether it started anything.
     */
    protected async bootDevice(device: QaapDevice): Promise<QaapDevice> {
        const key = deviceKey(device);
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
                const booted = this.bootedByQaaq.get(key);
                // The agent's own `open <app>` may have created the agent-device session without Qaaq knowing: release it
                // whenever the last Qaaq session on the device ends (best effort, a no-op when there is none).
                this.agentSessionOpen.delete(key);
                if (this.cli.isAvailable()) {
                    await this.serializeAgentDevice(key, () => this.cli.closeSession(device));
                }
                // An agent may shut a device down only when Qaaq booted it or created it. Never one that was already running.
                const shutdownAllowed = options.shutdown
                    && (options.agent !== true || booted !== undefined || device.ownedByQaaq);
                if (this.alreadyRunning.has(key)) {
                    return;
                }
                if (booted !== undefined || shutdownAllowed) {
                    try {
                        if (await this.stopDevice(device, { ...booted, ledgerBooted: booted !== undefined || shutdownAllowed })) {
                            shutDown.push(device.id);
                        }
                    } finally {
                        this.bootedByQaaq.delete(key);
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

    protected async inventory(): Promise<{ platforms: QaapDevicePlatformStatus[]; devices: QaapDevice[] }> {
        const [iosStatus, androidStatus] = await Promise.all([this.ios.status(), this.android.status()]);
        const [iosDevices, androidDevices] = await Promise.all([
            iosStatus.available ? this.ios.list() : Promise.resolve([]),
            androidStatus.available ? this.android.list() : Promise.resolve([])
        ]);
        const devices = [...iosDevices, ...androidDevices];
        for (const device of devices) {
            this.knownDevices.set(deviceKey(device), device);
        }
        return { platforms: [iosStatus, androidStatus], devices };
    }

    // ---- agent-device -----------------------------------------------------

    /**
     * agent-device calls for one device run one at a time: concurrent CLI calls race the daemon's registration
     * ("Daemon registration busy") and agent-device runs mutations serially anyway.
     */
    protected serializeAgentDevice<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = this.agentDeviceQueues.get(key) ?? Promise.resolve();
        const next = previous.then(task, task);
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
    protected async ensureAgentSession(device: QaapDevice): Promise<boolean> {
        const key = deviceKey(device);
        if (this.agentSessionOpen.has(key)) {
            return true;
        }
        try {
            const result = await this.cli.run(device, ['open', '--no-snapshot'], undefined, AGENT_OPEN_TIMEOUT_MS);
            if (result.exitCode !== 0) {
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
            throw new QaapDeviceError('failed', `agent-device ${args[0]} failed: ${result.stderr || result.stdout}`.trim());
        }
    }

    protected safeCommand(device: QaapDevice): string | undefined {
        try {
            return this.cli.buildCommand(device);
        } catch {
            return undefined;
        }
    }

    // ---- frames -------------------------------------------------------------

    protected async runFrameLoop(key: string, loop: QaapDeviceFrameLoop): Promise<void> {
        const interval = key.startsWith('ios:') ? IOS_FRAME_INTERVAL_MS : ANDROID_FRAME_INTERVAL_MS;
        let failures = 0;
        let gaveUp = false;
        let previous: Buffer | undefined;
        try {
            while (loop.listeners.size > 0) {
                const started = Date.now();
                try {
                    // Resolved on every capture: the device may have been booted, got a new serial or shut down since subscribe.
                    const device = this.knownDevices.get(key);
                    if (!device?.booted) {
                        throw new QaapDeviceError('not-found', 'The device is not running.');
                    }
                    const frame = await this.captureFrame(device);
                    failures = 0;
                    if (!previous || !previous.equals(frame.data)) {
                        previous = frame.data;
                        const size = readImageSize(frame.data);
                        if (size) {
                            this.frameSizes.set(key, size);
                        }
                        for (const listener of [...loop.listeners.keys()]) {
                            try {
                                await listener({ ...frame, width: size?.width, height: size?.height });
                            } catch (error) {
                                console.warn('[qaap] A frame listener failed:', error);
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
                const wait = interval - (Date.now() - started);
                if (wait > 0) {
                    await delay(wait);
                }
            }
        } finally {
            loop.running = false;
            if (gaveUp) {
                this.endFrameListeners(loop);
            }
            if (loop.listeners.size === 0 && this.frameLoops.get(key) === loop) {
                this.frameLoops.delete(key);
            }
        }
    }

    /** Fast capture for live frames: JPEG on iOS, PNG on Android. */
    protected async captureFrame(device: QaapDevice): Promise<QaapDeviceFrame> {
        if (device.platform === 'ios') {
            return { data: await this.ios.screenshot(device.id, 'jpeg'), mimeType: 'image/jpeg' };
        }
        return { data: await this.android.screenshot(this.requireSerial(device)), mimeType: 'image/png' };
    }

    protected async captureStill(device: QaapDevice): Promise<{ data: Buffer; mimeType: 'image/png' | 'image/jpeg' }> {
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
    protected findSession(caller: QaapDeviceCaller, deviceId: string | undefined): QaapDeviceSessionRecord {
        const candidates = [...this.sessions.values()].filter(session =>
            (caller.kind === 'user' || session.conversationId === caller.conversationId)
            && (deviceId === undefined || session.device.id === deviceId)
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

    protected sessionInfos(caller: QaapDeviceCaller): QaapDeviceSessionInfo[] {
        return [...this.sessions.values()]
            .filter(session => caller.kind === 'user' || session.conversationId === caller.conversationId)
            .map(session => this.sessionInfo(session, session.device));
    }

    protected sessionInfo(session: QaapDeviceSessionRecord, device: QaapDevice): QaapDeviceSessionInfo {
        return {
            sessionId: session.sessionId,
            conversationId: session.conversationId,
            hostId: QAAP_DEVICE_LOCAL_HOST_ID,
            deviceId: device.id,
            platform: device.platform,
            name: device.name,
            bootedByQaaq: this.bootedByQaaq.has(deviceKey(device)),
            openedAt: session.openedAt
        };
    }

    protected knownDeviceById(deviceId: string): QaapDevice | undefined {
        for (const device of this.knownDevices.values()) {
            if (device.id === deviceId) {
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

    protected checkHost(hostId: string | undefined): void {
        if (hostId !== undefined && hostId !== QAAP_DEVICE_LOCAL_HOST_ID) {
            throw new QaapDeviceError('not-found', 'Unknown device host.');
        }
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

function deviceKey(device: Pick<QaapDevice, 'platform' | 'id'>): string {
    return `${device.platform}:${device.id}`;
}

function sessionKey(conversationId: string, key: string): string {
    return `${conversationId}\u0000${key}`;
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}
