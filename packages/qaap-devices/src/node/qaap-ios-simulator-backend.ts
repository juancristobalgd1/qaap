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

import { inject, injectable } from '@theia/core/shared/inversify';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    QAAP_DEVICE_LOCAL_HOST_ID,
    QAAP_OWNED_DEVICE_NAME_PREFIX,
    QaapDevice,
    QaapDeviceAppInfo,
    QaapDeviceError,
    QaapDevicePlatformStatus
} from '../common/qaap-device-protocol';
import { parseSimctlDevicesJson, parseSimctlListAppsOutput } from '../common/qaap-device-parsers';
import { QaapDeviceCommandRunner } from './qaap-device-command-runner';

/** Name given to simulators Qaaq creates. Only names with the Qaaq prefix are ever shut down or reaped. */
export const QAAQ_OWNED_SIMULATOR_NAME = `${QAAP_OWNED_DEVICE_NAME_PREFIX}iPhone`;

/** Worst case of one iOS boot, from `simctl boot` to ready (the device_open HTTP wait is longer). */
export const QAAP_IOS_BOOT_BUDGET_MS = 240_000;
const BOOT_TOTAL_BUDGET_MS = QAAP_IOS_BOOT_BUDGET_MS;
/** Kept out of the boot budget for the shutdown Qaaq runs when a boot it started never became ready. */
const BOOT_CLEANUP_RESERVE_MS = 10_000;
const SIMCTL_TIMEOUT_MS = 60_000;
const SIMCTL_INSTALL_TIMEOUT_MS = 120_000;
const SCREENSHOT_TIMEOUT_MS = 30_000;
const SIPS_TIMEOUT_MS = 30_000;
const STATUS_CACHE_TTL_MS = 60_000;

interface SimctlRuntimeListing {
    readonly runtimes?: readonly {
        readonly identifier?: string;
        readonly name?: string;
        readonly version?: string;
        readonly isAvailable?: boolean;
        readonly supportedDeviceTypes?: readonly { readonly name?: string; readonly identifier?: string }[];
    }[];
}

/**
 * iOS Simulator through `xcrun simctl`. Only ever touches devices it is given by id, and creates new ones
 * named with the Qaaq prefix. It never erases or deletes a device.
 */
@injectable()
export class QaapIosSimulatorBackend {

    @inject(QaapDeviceCommandRunner)
    protected readonly runner: QaapDeviceCommandRunner;

    protected cachedAvailableUntil = 0;

    /** Overridable in tests. */
    protected platform(): NodeJS.Platform {
        return process.platform;
    }

    async status(): Promise<QaapDevicePlatformStatus> {
        if (this.platform() !== 'darwin') {
            return { platform: 'ios', available: false, detail: 'The iOS Simulator needs macOS with Xcode.' };
        }
        if (Date.now() < this.cachedAvailableUntil) {
            return { platform: 'ios', available: true };
        }
        const probe = await this.runner.run('xcrun', ['simctl', 'help'], { timeoutMs: SIMCTL_TIMEOUT_MS });
        if (probe.exitCode !== 0) {
            return { platform: 'ios', available: false, detail: firstLine(probe.stderr) || 'Xcode command line tools are not available (xcrun simctl failed).' };
        }
        this.cachedAvailableUntil = Date.now() + STATUS_CACHE_TTL_MS;
        return { platform: 'ios', available: true };
    }

    async list(): Promise<QaapDevice[]> {
        if (!(await this.status()).available) {
            return [];
        }
        const [devices, runtimes] = await Promise.all([
            this.runner.run('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { timeoutMs: SIMCTL_TIMEOUT_MS }),
            this.runner.run('xcrun', ['simctl', 'list', 'runtimes', '-j'], { timeoutMs: SIMCTL_TIMEOUT_MS })
        ]);
        if (devices.exitCode !== 0) {
            return [];
        }
        return parseSimctlDevicesJson(String(devices.stdout), runtimes.exitCode === 0 ? String(runtimes.stdout) : undefined);
    }

    /**
     * Boots a simulator and waits until it is ready, within `BOOT_TOTAL_BUDGET_MS` in total. `alreadyRunning` is true
     * when simctl reports the simulator as Booted before Qaaq touched it: Qaaq did not start it and must never shut
     * it down. When Qaaq started the boot and the readiness wait fails, Qaaq shuts the simulator down again here.
     */
    async boot(udid: string): Promise<{ alreadyRunning: boolean }> {
        const deadline = Date.now() + BOOT_TOTAL_BUDGET_MS;
        const boot = await this.runner.run('xcrun', ['simctl', 'boot', udid], { timeoutMs: SIMCTL_TIMEOUT_MS });
        const alreadyRunning = boot.exitCode !== 0 && /current state: Booted/i.test(boot.stderr);
        if (boot.exitCode !== 0 && !alreadyRunning) {
            throw new QaapDeviceError('failed', `The iOS simulator did not boot: ${firstLine(boot.stderr) || `exit ${boot.exitCode}`}`);
        }
        const ready = await this.runner.run('xcrun', ['simctl', 'bootstatus', udid, '-b'], {
            timeoutMs: remainingMs(deadline, BOOT_CLEANUP_RESERVE_MS)
        });
        if (ready.exitCode !== 0) {
            if (!alreadyRunning) {
                await this.runner.run('xcrun', ['simctl', 'shutdown', udid], { timeoutMs: BOOT_CLEANUP_RESERVE_MS });
            }
            throw new QaapDeviceError('failed', `The iOS simulator did not finish booting: ${firstLine(ready.stderr) || `exit ${ready.exitCode}`}`);
        }
        return { alreadyRunning };
    }

    async shutdown(udid: string): Promise<void> {
        const result = await this.runner.run('xcrun', ['simctl', 'shutdown', udid], { timeoutMs: SIMCTL_TIMEOUT_MS });
        if (result.exitCode !== 0 && !/current state: Shutdown/i.test(result.stderr)) {
            throw new QaapDeviceError('failed', `The iOS simulator did not shut down: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
    }

    /** PNG or JPEG bytes of the current screen, written by simctl to stdout (`-`). */
    async screenshot(udid: string, type: 'png' | 'jpeg'): Promise<Buffer> {
        const result = await this.runner.run('xcrun', ['simctl', 'io', udid, 'screenshot', `--type=${type}`, '-'], {
            binary: true,
            timeoutMs: SCREENSHOT_TIMEOUT_MS,
            maxBuffer: 64 * 1024 * 1024
        });
        const image = result.stdout as Buffer;
        if (result.exitCode !== 0 || image.length === 0) {
            throw new QaapDeviceError('failed', `The screenshot failed: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
        return image;
    }

    /** Sets or toggles Light/Dark appearance on the simulator (`xcrun simctl ui <udid> appearance`). */
    async setAppearance(udid: string, mode: 'toggle' | 'light' | 'dark'): Promise<void> {
        let next: 'light' | 'dark';
        if (mode === 'toggle') {
            const current = await this.runner.run('xcrun', ['simctl', 'ui', udid, 'appearance'], { timeoutMs: SIMCTL_TIMEOUT_MS });
            next = String(current.stdout).trim().toLowerCase() === 'dark' ? 'light' : 'dark';
        } else {
            next = mode;
        }
        const result = await this.runner.run('xcrun', ['simctl', 'ui', udid, 'appearance', next], { timeoutMs: SIMCTL_TIMEOUT_MS });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Could not switch appearance: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
    }

    /** Increments or decrements Dynamic Type size (`xcrun simctl ui <udid> content_size`). */
    async stepTextSize(udid: string, direction: 'increment' | 'decrement'): Promise<void> {
        const result = await this.runner.run('xcrun', ['simctl', 'ui', udid, 'content_size', direction], { timeoutMs: SIMCTL_TIMEOUT_MS });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Could not adjust text size: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
    }

    /** Opens a web URL or custom app deep link on the simulator (`xcrun simctl openurl`). */
    async openUrl(udid: string, url: string): Promise<void> {
        const result = await this.runner.run('xcrun', ['simctl', 'openurl', udid, url], { timeoutMs: SIMCTL_TIMEOUT_MS });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Could not open URL: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
    }

    /** Opens the iOS Settings app (`com.apple.Preferences`). */
    async openSettings(udid: string): Promise<void> {
        const result = await this.runner.run('xcrun', ['simctl', 'launch', udid, 'com.apple.Preferences'], { timeoutMs: SIMCTL_TIMEOUT_MS });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Could not open Settings: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
    }

    /** Lists user-installed apps on a booted simulator (`xcrun simctl listapps <udid>`). */
    async listApps(udid: string): Promise<QaapDeviceAppInfo[]> {
        const result = await this.runner.run('xcrun', ['simctl', 'listapps', udid], {
            timeoutMs: SIMCTL_TIMEOUT_MS,
            maxBuffer: 16 * 1024 * 1024
        });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Could not list installed apps: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
        return parseSimctlListAppsOutput(String(result.stdout));
    }

    /** Launches an installed app by bundle id (`xcrun simctl launch`). */
    async launchApp(udid: string, bundleId: string): Promise<void> {
        const result = await this.runner.run('xcrun', ['simctl', 'launch', udid, bundleId], { timeoutMs: SIMCTL_TIMEOUT_MS });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Could not launch ${bundleId}: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
    }

    /** Terminates a running app by bundle id (`xcrun simctl terminate`). */
    async terminateApp(udid: string, bundleId: string, options?: { readonly ignoreNotRunning?: boolean }): Promise<void> {
        const result = await this.runner.run('xcrun', ['simctl', 'terminate', udid, bundleId], { timeoutMs: SIMCTL_TIMEOUT_MS });
        if (result.exitCode !== 0 && !options?.ignoreNotRunning) {
            throw new QaapDeviceError('failed', `Could not stop ${bundleId}: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
    }

    /** Installs a local `.app` bundle on the simulator (`xcrun simctl install`). */
    async installApp(udid: string, appPath: string): Promise<void> {
        const result = await this.runner.run('xcrun', ['simctl', 'install', udid, appPath], { timeoutMs: SIMCTL_INSTALL_TIMEOUT_MS });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Could not install app: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
    }

    /**
     * Shrinks an image so its longest edge is `maxEdge` px, as JPEG, with `sips` (macOS only). Without sips the
     * original image is returned unchanged.
     */
    async resize(image: Buffer, mimeType: 'image/png' | 'image/jpeg', maxEdge: number): Promise<{ data: Buffer; mimeType: 'image/png' | 'image/jpeg' }> {
        return resizeWithSips(this.runner, this.platform(), image, mimeType, maxEdge);
    }

    /**
     * Creates a Qaaq-owned iPhone with the newest iOS runtime and the newest plain `iPhone NN` device type that
     * runtime supports.
     */
    async createOwned(): Promise<QaapDevice> {
        const runtimes = await this.runner.run('xcrun', ['simctl', 'list', 'runtimes', '-j'], { timeoutMs: SIMCTL_TIMEOUT_MS });
        if (runtimes.exitCode !== 0) {
            throw new QaapDeviceError('unavailable', 'Could not list the simulator runtimes.');
        }
        const choice = chooseRuntimeAndDeviceType(String(runtimes.stdout));
        if (!choice) {
            throw new QaapDeviceError('unavailable', 'No iOS simulator runtime with an iPhone device type is installed.');
        }
        const created = await this.runner.run('xcrun', ['simctl', 'create', QAAQ_OWNED_SIMULATOR_NAME, choice.deviceTypeId, choice.runtimeId], { timeoutMs: SIMCTL_TIMEOUT_MS });
        const udid = String(created.stdout).trim();
        if (created.exitCode !== 0 || !udid) {
            throw new QaapDeviceError('failed', `The simulator could not be created: ${firstLine(created.stderr) || `exit ${created.exitCode}`}`);
        }
        return {
            hostId: QAAP_DEVICE_LOCAL_HOST_ID,
            id: udid,
            platform: 'ios',
            name: QAAQ_OWNED_SIMULATOR_NAME,
            version: choice.runtimeName,
            booted: false,
            ownedByQaaq: true
        };
    }
}

/** Newest available iOS runtime, and the newest `iPhone NN` device type it supports. Exported for tests. */
export function chooseRuntimeAndDeviceType(runtimesJson: string): { runtimeId: string; runtimeName: string; deviceTypeId: string } | undefined {
    let listing: SimctlRuntimeListing;
    try {
        listing = JSON.parse(runtimesJson) as SimctlRuntimeListing;
    } catch {
        return undefined;
    }
    const runtimes = (listing.runtimes ?? [])
        .filter(runtime => runtime.isAvailable !== false && runtime.identifier !== undefined && /SimRuntime\.iOS-/.test(runtime.identifier))
        .sort((left, right) => compareVersions(right.version ?? '', left.version ?? ''));
    for (const runtime of runtimes) {
        const types = (runtime.supportedDeviceTypes ?? [])
            .filter(type => type.identifier !== undefined && /^iPhone \d+$/.test(type.name ?? ''))
            .sort((left, right) => iPhoneNumber(right.name) - iPhoneNumber(left.name));
        if (types.length > 0 && runtime.identifier) {
            return {
                runtimeId: runtime.identifier,
                runtimeName: runtime.name ?? `iOS ${runtime.version ?? ''}`.trim(),
                deviceTypeId: types[0].identifier as string
            };
        }
    }
    return undefined;
}

function iPhoneNumber(name: string | undefined): number {
    return Number(/\d+/.exec(name ?? '')?.[0] ?? 0);
}

function compareVersions(left: string, right: string): number {
    const a = left.split('.').map(part => Number(part) || 0);
    const b = right.split('.').map(part => Number(part) || 0);
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
        const difference = (a[index] ?? 0) - (b[index] ?? 0);
        if (difference !== 0) {
            return difference;
        }
    }
    return 0;
}

/** Shared by the iOS and Android backends: `sips -Z` on macOS, the original image elsewhere. */
export async function resizeWithSips(
    runner: QaapDeviceCommandRunner,
    platform: NodeJS.Platform,
    image: Buffer,
    mimeType: 'image/png' | 'image/jpeg',
    maxEdge: number
): Promise<{ data: Buffer; mimeType: 'image/png' | 'image/jpeg' }> {
    if (platform !== 'darwin') {
        return { data: image, mimeType };
    }
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-device-'));
    try {
        const input = path.join(directory, mimeType === 'image/png' ? 'in.png' : 'in.jpg');
        const output = path.join(directory, 'out.jpg');
        fs.writeFileSync(input, image);
        const result = await runner.run('sips', ['-Z', String(Math.max(1, Math.round(maxEdge))), '-s', 'format', 'jpeg', input, '--out', output], { timeoutMs: SIPS_TIMEOUT_MS });
        if (result.exitCode !== 0 || !fs.existsSync(output)) {
            return { data: image, mimeType };
        }
        return { data: fs.readFileSync(output), mimeType: 'image/jpeg' };
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

/** Milliseconds left until `deadline`, minus a reserve, never below one second. */
export function remainingMs(deadline: number, reserveMs: number = 0): number {
    return Math.max(1_000, deadline - Date.now() - reserveMs);
}

function firstLine(text: string): string {
    return text.split(/\r?\n/).find(line => line.trim().length > 0)?.trim() ?? '';
}
