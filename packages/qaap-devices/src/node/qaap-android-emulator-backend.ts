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
import { ChildProcess, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    QAAP_DEVICE_LOCAL_HOST_ID,
    QAAP_OWNED_AVD_NAME_PREFIX,
    QaapDevice,
    QaapDeviceAppInfo,
    QaapDeviceError,
    QaapDevicePlatformStatus
} from '../common/qaap-device-protocol';
import { computeAndroidH264Size, parseAdbDevices, parseAdbPmPackagesOutput, parseWmSizeOutput } from '../common/qaap-device-parsers';
import { QaapDeviceCommandRunner } from './qaap-device-command-runner';
import { terminateOwnedEmulatorsSync, terminateVerifiedEmulatorSync } from './qaap-device-process';
import { remainingMs, resizeWithSips } from './qaap-ios-simulator-backend';

/** AVD name Qaaq creates. Owned AVDs always start with QAAP_OWNED_AVD_NAME_PREFIX. */
export const QAAQ_OWNED_AVD_NAME = `${QAAP_OWNED_AVD_NAME_PREFIX}Phone`;

const ADB_TIMEOUT_MS = 20_000;
const ADB_INSTALL_TIMEOUT_MS = 120_000;
/** Worst case of one Android boot, from the emulator start to `sys.boot_completed` (the device_open HTTP wait is longer). */
export const QAAP_ANDROID_BOOT_BUDGET_MS = 300_000;
/** How long a new emulator may stay `unauthorized` in adb before the boot fails with an explanation. */
const UNAUTHORIZED_GRACE_MS = 45_000;
const SERIAL_POLL_MS = 250;
const BOOT_POLL_MS = 400;
const STOP_POLL_MS = 500;
const SCREENCAP_TIMEOUT_MS = 30_000;
const WAKE_TIMEOUT_MS = 5_000;
const STOP_WAIT_MS = 10_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

/** Choice of system image for an owned AVD. */
export interface QaapAndroidSystemImage {
    /** API level for ordering, minor version included (`android-36.1` → 36.1). */
    readonly api: number;
    /** The `system-images` platform directory as installed (`android-36`, `android-36.1`). Defaults to `android-<api>`. */
    readonly platform?: string;
    readonly tag: string;
    readonly abi: string;
}

/**
 * Android Emulator through the SDK's `adb` and `emulator`. Owned AVDs are written as plain files (no avdmanager on
 * the machines Qaaq runs on). Only the emulators Qaaq booted, or that carry its `qaap.owner` property, are shut
 * down. `adb kill-server` is never used: it would stop other tools' adb sessions too.
 */
@injectable()
export class QaapAndroidEmulatorBackend {

    @inject(QaapDeviceCommandRunner)
    protected readonly runner: QaapDeviceCommandRunner;

    /** Persistent `adb -s <serial> shell` pipes for sub-30ms tap/swipe/home without spawning per event. */
    protected readonly inputShells = new Map<string, ChildProcess>();
    /** Private 0700 temp directory reused for `adb emu screenrecord screenshot` host captures. */
    protected screenshotTempDir: string | undefined;

    /** Overridable in tests. */
    protected platform(): NodeJS.Platform {
        return process.platform;
    }

    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }

    protected homeDirectory(): string {
        return os.homedir();
    }

    /** `~/.android/avd`, unless a test points it elsewhere. */
    protected avdHome(): string {
        return path.join(this.homeDirectory(), '.android', 'avd');
    }

    /** First existing SDK among ANDROID_HOME, ANDROID_SDK_ROOT and the platform default. */
    sdkRoot(): string | undefined {
        const env = this.env();
        const home = this.homeDirectory();
        const defaults = this.platform() === 'darwin'
            ? [path.join(home, 'Library', 'Android', 'sdk')]
            : this.platform() === 'linux' ? [path.join(home, 'Android', 'Sdk')] : [];
        const candidates = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, ...defaults].filter((value): value is string => Boolean(value));
        return candidates.find(candidate => isDirectory(candidate));
    }

    protected adbPath(sdk: string): string {
        return path.join(sdk, 'platform-tools', 'adb');
    }

    protected emulatorPath(sdk: string): string {
        return path.join(sdk, 'emulator', 'emulator');
    }

    async status(): Promise<QaapDevicePlatformStatus> {
        const sdk = this.sdkRoot();
        if (!sdk) {
            return {
                platform: 'android',
                available: false,
                detail: 'The Android SDK was not found. Set ANDROID_HOME or install it at ~/Library/Android/sdk (macOS) or ~/Android/Sdk (Linux).'
            };
        }
        if (!fs.existsSync(this.adbPath(sdk)) || !fs.existsSync(this.emulatorPath(sdk))) {
            return { platform: 'android', available: false, detail: 'The Android SDK is missing platform-tools/adb or emulator/emulator.' };
        }
        return { platform: 'android', available: true };
    }

    /** AVDs (from `emulator -list-avds`), with the serial of each running one mapped by its AVD name. */
    async list(): Promise<QaapDevice[]> {
        const sdk = this.sdkRoot();
        if (!sdk || !(await this.status()).available) {
            return [];
        }
        const avds = await this.listAvdNames(sdk);
        const runningByAvd = await this.runningAvds(sdk);
        return avds.map(avd => {
            const serial = runningByAvd.get(avd);
            return {
                hostId: QAAP_DEVICE_LOCAL_HOST_ID,
                id: avd,
                platform: 'android',
                name: avd.replace(/_/g, ' '),
                booted: serial !== undefined,
                serial,
                ownedByQaaq: avd.startsWith(QAAP_OWNED_AVD_NAME_PREFIX)
            };
        });
    }

    /**
     * Starts the AVD detached (no window, no audio, no snapshot saved), tagged with `qaap.owner=<token>`, and waits
     * for its serial and `sys.boot_completed`, within `QAAP_ANDROID_BOOT_BUDGET_MS` in total. `alreadyRunning` is true
     * when the AVD already had a running serial: Qaaq did not start it and must never shut it down. On failure the
     * emulator process Qaaq started is terminated.
     */
    async boot(avd: string, token: string): Promise<{ serial: string; pid?: number; alreadyRunning: boolean }> {
        const sdk = this.requireSdk();
        const deadline = Date.now() + QAAP_ANDROID_BOOT_BUDGET_MS;
        const running = (await this.runningAvds(sdk)).get(avd);
        if (running) {
            await this.ensureAwake(running);
            return { serial: running, alreadyRunning: true };
        }
        // Every emulator serial already listed, whatever its state (an `unauthorized` one is not "new").
        const before = new Set([...(await this.serials(sdk)), ...(await this.allEmulatorSerials(sdk))]);
        const pid = await this.runner.spawnDetached(this.emulatorPath(sdk), [
            // -skip-adb-auth: a headless emulator Qaaq boots has no screen to accept the adb key, and the machine's
            // running adb server may hold other keys (another HOME or SDK). adb only listens on localhost.
            '-avd', avd, '-no-window', '-no-audio', '-no-boot-anim', '-no-metrics', '-no-snapshot-save',
            '-gpu', 'host', '-skip-adb-auth',
            '-prop', `qaap.owner=${token}`
        ], { env: { ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk } });
        try {
            const serial = await this.waitForNewSerial(sdk, avd, before, deadline);
            await this.waitForBootCompleted(sdk, serial, deadline);
            await this.ensureAwake(serial);
            return { serial, pid, alreadyRunning: false };
        } catch (error) {
            this.terminateProcess(pid);
            terminateOwnedEmulatorsSync(avd, token);
            throw error;
        }
    }

    /**
     * Wakes a headless emulator whose display booted asleep (common with Quick Boot snapshots), keeps the display
     * awake while plugged in, and dismisses a non-secure keyguard. Best-effort: never fails open/boot.
     */
    async ensureAwake(serial: string): Promise<void> {
        const sdk = this.sdkRoot();
        if (!sdk) {
            return;
        }
        try {
            await this.runner.run(
                this.adbPath(sdk),
                ['-s', serial, 'shell', 'svc power stayon true; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard'],
                { timeoutMs: WAKE_TIMEOUT_MS }
            );
        } catch {
            // Best-effort wake; do not fail device open if one shell command is unsupported.
        }
    }

    /**
     * Captures directly from the emulator's host framebuffer (`adb emu screenrecord screenshot`).
     * Faster than `adb exec-out screencap` (~60 ms vs ~140 ms) and renders `FLAG_SECURE` windows (lockscreen PIN pad,
     * password dialogs, auth screens) that Android SurfaceFlinger blanks to black in guest `screencap`.
     * Returns `undefined` if unsupported or if the file was not written, so callers fall back to `screencap`.
     */
    async screenshotHost(serial: string): Promise<Buffer | undefined> {
        const sdk = this.requireSdk();
        const dir = this.ensureScreenshotTempDir();
        const filePath = path.join(dir, `frame-${randomUUID()}.png`);
        try {
            const result = await this.runner.run(
                this.adbPath(sdk),
                ['-s', serial, 'emu', 'screenrecord', 'screenshot', filePath],
                { timeoutMs: SCREENCAP_TIMEOUT_MS }
            );
            if (result.exitCode !== 0 || !fs.existsSync(filePath)) {
                return undefined;
            }
            const image = await fs.promises.readFile(filePath);
            if (image.length < PNG_MAGIC.length || !image.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
                return undefined;
            }
            return image;
        } catch {
            return undefined;
        } finally {
            await fs.promises.rm(filePath, { force: true }).catch(() => undefined);
        }
    }

    async screenshot(serial: string): Promise<Buffer> {
        const hostImage = await this.screenshotHost(serial);
        if (hostImage) {
            return hostImage;
        }
        const sdk = this.requireSdk();
        const result = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'exec-out', 'screencap', '-p'], {
            binary: true,
            timeoutMs: SCREENCAP_TIMEOUT_MS,
            maxBuffer: 64 * 1024 * 1024
        });
        const image = result.stdout as Buffer;
        if (result.exitCode !== 0 || image.length === 0) {
            throw new QaapDeviceError('failed', `The screenshot failed: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
        return image;
    }

    /** Raw uncompressed framebuffer (`screencap` without `-p`): skips slow PNG compression on the emulator CPU. */
    async screenshotRaw(serial: string): Promise<Buffer> {
        const sdk = this.requireSdk();
        const result = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'exec-out', 'screencap'], {
            binary: true,
            timeoutMs: SCREENCAP_TIMEOUT_MS,
            maxBuffer: 64 * 1024 * 1024
        });
        const raw = result.stdout as Buffer;
        if (result.exitCode !== 0 || raw.length < 16) {
            throw new QaapDeviceError('failed', `The raw screenshot failed: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
        return raw;
    }

    /** Queries the emulator's logical display size (`wm size`), used to size the H.264 stream. */
    async screenSize(serial: string): Promise<{ width: number; height: number } | undefined> {
        const sdk = this.sdkRoot();
        if (!sdk) {
            return undefined;
        }
        const result = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'shell', 'wm', 'size'], {
            timeoutMs: WAKE_TIMEOUT_MS
        });
        if (result.exitCode !== 0) {
            return undefined;
        }
        return parseWmSizeOutput(String(result.stdout));
    }

    /**
     * Spawns a continuous Annex-B H.264 stream (`adb exec-out screenrecord --output-format=h264 -`) for ~27-30 FPS
     * live viewing. Android caps each `screenrecord` run at 180 s, so callers respawn cleanly on exit 0.
     */
    spawnH264Stream(
        serial: string,
        options?: { readonly width?: number; readonly height?: number; readonly maxEdge?: number; readonly bitRate?: number }
    ): ChildProcess {
        const sdk = this.requireSdk();
        const bitRate = Math.max(500_000, Math.min(12_000_000, Math.round(options?.bitRate ?? 4_000_000)));
        const args = ['-s', serial, 'exec-out', 'screenrecord', '--output-format=h264', '--bit-rate', String(bitRate)];
        const sized = options?.width && options?.height
            ? computeAndroidH264Size(options.width, options.height, options.maxEdge ?? 960)
            : undefined;
        if (sized) {
            args.push('--size', `${sized.width}x${sized.height}`);
        }
        args.push('-');
        return spawn(this.adbPath(sdk), args, {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
        });
    }

    /** Shrinks a PNG for an agent. Uses sips on macOS; elsewhere the original PNG is returned. */
    async resize(image: Buffer, maxEdge: number): Promise<{ data: Buffer; mimeType: 'image/png' | 'image/jpeg' }> {
        return resizeWithSips(this.runner, this.platform(), image, 'image/png', maxEdge);
    }

    async tap(serial: string, x: number, y: number): Promise<void> {
        const line = `input tap ${Math.round(x)} ${Math.round(y)}`;
        if (this.writePersistentInput(serial, line)) {
            return;
        }
        await this.shell(serial, ['input', 'tap', String(Math.round(x)), String(Math.round(y))]);
    }

    async swipe(serial: string, x1: number, y1: number, x2: number, y2: number, durationMs: number = 180): Promise<void> {
        const ms = Math.max(40, Math.min(2000, Math.round(durationMs)));
        const args = [String(Math.round(x1)), String(Math.round(y1)), String(Math.round(x2)), String(Math.round(y2)), String(ms)];
        if (this.writePersistentInput(serial, `input swipe ${args.join(' ')}`)) {
            return;
        }
        await this.shell(serial, ['input', 'swipe', ...args]);
    }

    async home(serial: string): Promise<void> {
        if (this.writePersistentInput(serial, 'input keyevent KEYCODE_WAKEUP && input keyevent KEYCODE_HOME')) {
            return;
        }
        await this.shell(serial, ['input keyevent KEYCODE_WAKEUP && input keyevent KEYCODE_HOME']);
    }

    async back(serial: string): Promise<void> {
        if (this.writePersistentInput(serial, 'input keyevent KEYCODE_BACK')) {
            return;
        }
        await this.shell(serial, ['input', 'keyevent', 'KEYCODE_BACK']);
    }

    async pressKey(serial: string, key: 'enter' | 'backspace' | 'wake' | 'lock'): Promise<void> {
        const keycode = key === 'enter'
            ? 'KEYCODE_ENTER'
            : key === 'backspace'
                ? 'KEYCODE_DEL'
                : key === 'wake'
                    ? 'KEYCODE_WAKEUP'
                    : 'KEYCODE_SLEEP';
        if (this.writePersistentInput(serial, `input keyevent ${keycode}`)) {
            return;
        }
        await this.shell(serial, ['input', 'keyevent', keycode]);
    }

    async typeText(serial: string, text: string, submit?: boolean): Promise<void> {
        const encoded = encodeAndroidInputText(text);
        if (encoded.length > 0) {
            await this.shell(serial, ['input', 'text', encoded]);
        }
        if (submit) {
            await this.pressKey(serial, 'enter');
        }
    }

    async setAppearance(serial: string, mode: 'toggle' | 'light' | 'dark'): Promise<void> {
        const sdk = this.requireSdk();
        let next: 'yes' | 'no';
        if (mode === 'toggle') {
            const current = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'shell', 'cmd', 'uimode', 'night'], { timeoutMs: ADB_TIMEOUT_MS });
            next = /:\s*yes\b/i.test(String(current.stdout)) ? 'no' : 'yes';
        } else {
            next = mode === 'dark' ? 'yes' : 'no';
        }
        await this.shell(serial, ['cmd', 'uimode', 'night', next]);
    }

    async stepTextSize(serial: string, direction: 'increment' | 'decrement'): Promise<void> {
        const sdk = this.requireSdk();
        const current = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'shell', 'settings', 'get', 'system', 'font_scale'], { timeoutMs: ADB_TIMEOUT_MS });
        const parsed = Number.parseFloat(String(current.stdout).trim());
        const base = Number.isFinite(parsed) && parsed > 0 ? parsed : 1.0;
        const delta = direction === 'increment' ? 0.15 : -0.15;
        const next = Math.max(0.85, Math.min(1.45, Math.round((base + delta) * 100) / 100));
        await this.shell(serial, ['settings', 'put', 'system', 'font_scale', next.toFixed(2)]);
    }

    async rotate(serial: string): Promise<void> {
        const sdk = this.requireSdk();
        const current = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'shell', 'settings', 'get', 'system', 'user_rotation'], { timeoutMs: ADB_TIMEOUT_MS });
        const next = String(current.stdout).trim() === '1' ? '0' : '1';
        await this.shell(serial, [`settings put system accelerometer_rotation 0 && settings put system user_rotation ${next}`]);
    }

    async openUrl(serial: string, url: string): Promise<void> {
        await this.shell(serial, [`am start -a android.intent.action.VIEW -d ${shellSingleQuote(url)}`]);
    }

    async openSettings(serial: string): Promise<void> {
        await this.shell(serial, ['am', 'start', '-a', 'android.settings.SETTINGS']);
    }

    /** Lists third-party (user-installed) packages (`adb -s <serial> shell pm list packages -3`). */
    async listApps(serial: string): Promise<QaapDeviceAppInfo[]> {
        const sdk = this.requireSdk();
        const result = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'shell', 'pm', 'list', 'packages', '-3'], {
            timeoutMs: ADB_TIMEOUT_MS
        });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Could not list installed apps: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
        return parseAdbPmPackagesOutput(String(result.stdout));
    }

    /** Launches an installed package's launcher activity (`adb -s <serial> shell monkey`). */
    async launchApp(serial: string, packageName: string): Promise<void> {
        await this.shell(serial, ['monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1']);
    }

    /** Force-stops an installed package (`adb -s <serial> shell am force-stop`). */
    async terminateApp(serial: string, packageName: string): Promise<void> {
        await this.shell(serial, ['am', 'force-stop', packageName]);
    }

    /** Installs or updates a local `.apk` file (`adb -s <serial> install -r`). */
    async installApp(serial: string, apkPath: string): Promise<void> {
        const sdk = this.requireSdk();
        const result = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'install', '-r', apkPath], {
            timeoutMs: ADB_INSTALL_TIMEOUT_MS
        });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Could not install APK: ${firstLine(result.stderr || String(result.stdout)) || `exit ${result.exitCode}`}`);
        }
    }

    closeInputSession(serial: string): void {
        const child = this.inputShells.get(serial);
        if (!child) {
            return;
        }
        this.inputShells.delete(serial);
        this.terminateInputShell(child);
    }

    closeAllInputSessionsSync(): void {
        for (const child of this.inputShells.values()) {
            this.terminateInputShell(child);
        }
        this.inputShells.clear();
        if (this.screenshotTempDir) {
            try {
                fs.rmSync(this.screenshotTempDir, { recursive: true, force: true });
            } catch {
                // Ignore temp cleanup errors on shutdown.
            }
            this.screenshotTempDir = undefined;
        }
    }

    protected ensureScreenshotTempDir(): string {
        if (this.screenshotTempDir && fs.existsSync(this.screenshotTempDir)) {
            return this.screenshotTempDir;
        }
        this.screenshotTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-android-shot-'));
        return this.screenshotTempDir;
    }

    /**
     * Shuts the emulator down through the emulator console (`adb emu kill`), then terminates its process if it
     * is still alive after 10 s. Only for emulators Qaaq booted (`ledgerBooted`) or whose `qaap.owner` property
     * matches `token`. Returns false (and touches nothing) for any other emulator.
     */
    async shutdown(serial: string, options: { readonly token: string; readonly ledgerBooted: boolean; readonly pid?: number }): Promise<boolean> {
        const sdk = this.requireSdk();
        const running = (await this.serials(sdk)).includes(serial);
        if (!running) {
            if (options.pid !== undefined) {
                this.terminateProcess(options.pid);
            }
            return true;
        }
        const owner = await this.getProperty(sdk, serial, 'qaap.owner');
        if (!options.ledgerBooted && owner !== options.token) {
            return false;
        }
        this.closeInputSession(serial);
        await this.runner.run(this.adbPath(sdk), ['-s', serial, 'emu', 'kill'], { timeoutMs: ADB_TIMEOUT_MS });
        const deadline = Date.now() + STOP_WAIT_MS;
        while (Date.now() < deadline) {
            if (!(await this.serials(sdk)).includes(serial)) {
                break;
            }
            await delay(STOP_POLL_MS);
        }
        if (options.pid !== undefined && this.isProcessAlive(options.pid)) {
            this.terminateProcess(options.pid);
        }
        return true;
    }

    /** Creates (or reuses) the Qaaq AVD from the newest installed system image. */
    async createOwned(): Promise<QaapDevice> {
        const sdk = this.requireSdk();
        const name = this.writeOwnedAvd(sdk, this.avdHome());
        return {
            hostId: QAAP_DEVICE_LOCAL_HOST_ID,
            id: name,
            platform: 'android',
            name: name.replace(/_/g, ' '),
            booted: false,
            ownedByQaaq: true
        };
    }

    /**
     * Writes `Qaaq_Phone.ini` and `Qaaq_Phone.avd/config.ini` under `avdHome`. An existing AVD of that name is kept
     * as it is. Returns the AVD name.
     */
    writeOwnedAvd(sdk: string, avdHome: string, hostArch: string = process.arch): string {
        const iniPath = path.join(avdHome, `${QAAQ_OWNED_AVD_NAME}.ini`);
        if (fs.existsSync(iniPath)) {
            return QAAQ_OWNED_AVD_NAME;
        }
        const image = chooseSystemImage(sdk, hostArch);
        if (!image) {
            throw new QaapDeviceError('unavailable', 'No Android system image is installed. Install one with the Android SDK Manager (for example a Google Play arm64 image).');
        }
        const avdDirectory = path.join(avdHome, `${QAAQ_OWNED_AVD_NAME}.avd`);
        fs.mkdirSync(avdDirectory, { recursive: true });
        fs.writeFileSync(iniPath, renderAvdIni(avdHome, image), 'utf8');
        fs.writeFileSync(path.join(avdDirectory, 'config.ini'), renderAvdConfig(image), 'utf8');
        return QAAQ_OWNED_AVD_NAME;
    }

    protected requireSdk(): string {
        const sdk = this.sdkRoot();
        if (!sdk) {
            throw new QaapDeviceError('unavailable', 'The Android SDK was not found.');
        }
        return sdk;
    }

    protected async listAvdNames(sdk: string): Promise<string[]> {
        const result = await this.runner.run(this.emulatorPath(sdk), ['-list-avds'], { timeoutMs: ADB_TIMEOUT_MS });
        if (result.exitCode !== 0) {
            return [];
        }
        return String(result.stdout).split(/\r?\n/)
            .map(line => line.trim())
            .filter(line => /^[A-Za-z0-9._-]+$/.test(line));
    }

    protected async serials(sdk: string): Promise<string[]> {
        const result = await this.runner.run(this.adbPath(sdk), ['devices'], { timeoutMs: ADB_TIMEOUT_MS });
        if (result.exitCode !== 0) {
            return [];
        }
        return parseAdbDevices(String(result.stdout))
            .filter(device => device.state === 'device')
            .map(device => device.serial);
    }

    /** Maps AVD name to serial for running emulators (`adb -s <serial> emu avd name`, first line). */
    protected async runningAvds(sdk: string): Promise<Map<string, string>> {
        const map = new Map<string, string>();
        for (const serial of await this.serials(sdk)) {
            const name = await this.avdName(sdk, serial);
            if (name) {
                map.set(name, serial);
            }
        }
        return map;
    }

    protected async avdName(sdk: string, serial: string): Promise<string | undefined> {
        const result = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'emu', 'avd', 'name'], { timeoutMs: ADB_TIMEOUT_MS });
        if (result.exitCode !== 0) {
            return undefined;
        }
        return firstLine(String(result.stdout)) || undefined;
    }

    protected async getProperty(sdk: string, serial: string, property: string): Promise<string | undefined> {
        const result = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'shell', 'getprop', property], { timeoutMs: ADB_TIMEOUT_MS });
        return result.exitCode === 0 ? firstLine(String(result.stdout)) : undefined;
    }

    protected async shell(serial: string, args: string[]): Promise<void> {
        const sdk = this.requireSdk();
        const result = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'shell', ...args], { timeoutMs: ADB_TIMEOUT_MS });
        if (result.exitCode !== 0) {
            throw new QaapDeviceError('failed', `adb shell failed: ${firstLine(result.stderr) || `exit ${result.exitCode}`}`);
        }
    }

    protected async waitForNewSerial(sdk: string, avd: string, before: ReadonlySet<string>, deadline: number): Promise<string> {
        let unauthorizedSince: number | undefined;
        while (Date.now() < deadline) {
            const result = await this.runner.run(this.adbPath(sdk), ['devices'], { timeoutMs: ADB_TIMEOUT_MS });
            const parsed = result.exitCode === 0 ? parseAdbDevices(String(result.stdout)) : [];
            for (const entry of parsed) {
                if (entry.state === 'device' && !before.has(entry.serial) && await this.avdName(sdk, entry.serial) === avd) {
                    return entry.serial;
                }
            }
            // A new emulator stuck in `unauthorized`: the running adb server holds other keys than the ones the
            // emulator trusts (~/.android/adbkey of another user or HOME). Waiting longer never fixes that.
            if (parsed.some(entry => entry.state === 'unauthorized' && !before.has(entry.serial))) {
                unauthorizedSince ??= Date.now();
                if (Date.now() - unauthorizedSince > UNAUTHORIZED_GRACE_MS) {
                    throw new QaapDeviceError('failed', `The emulator ${avd} started but adb reports it as unauthorized: the adb server `
                        + 'running on this machine uses other keys than ~/.android/adbkey. Restart it with `adb kill-server` and open the device again.');
                }
            } else {
                unauthorizedSince = undefined;
            }
            await delay(SERIAL_POLL_MS);
        }
        throw new QaapDeviceError('failed', `The emulator ${avd} did not appear in adb devices in time.`);
    }

    protected async allEmulatorSerials(sdk: string): Promise<string[]> {
        const result = await this.runner.run(this.adbPath(sdk), ['devices'], { timeoutMs: ADB_TIMEOUT_MS });
        return result.exitCode === 0 ? parseAdbDevices(String(result.stdout)).map(device => device.serial) : [];
    }

    protected async waitForBootCompleted(sdk: string, serial: string, deadline: number): Promise<void> {
        while (Date.now() < deadline) {
            const result = await this.runner.run(this.adbPath(sdk), ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], {
                timeoutMs: Math.min(ADB_TIMEOUT_MS, remainingMs(deadline))
            });
            if (result.exitCode === 0 && firstLine(String(result.stdout)) === '1') {
                return;
            }
            await delay(BOOT_POLL_MS);
        }
        throw new QaapDeviceError('failed', `The emulator ${serial} did not finish booting in time.`);
    }

    /** Writes one `input ...` command to a persistent `adb shell` pipe; returns false to fall back to one-shot `shell()`. */
    protected writePersistentInput(serial: string, command: string): boolean {
        const sdk = this.sdkRoot();
        if (!sdk) {
            return false;
        }
        const adb = this.adbPath(sdk);
        try {
            if (fs.statSync(adb).size === 0) {
                return false;
            }
        } catch {
            return false;
        }
        let child = this.inputShells.get(serial);
        if (!child || child.killed || child.exitCode !== null || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
            try {
                child = spawn(adb, ['-s', serial, 'shell'], {
                    stdio: ['pipe', 'ignore', 'ignore'],
                    windowsHide: true
                });
                const spawned = child;
                this.inputShells.set(serial, spawned);
                const cleanup = (): void => {
                    if (this.inputShells.get(serial) === spawned) {
                        this.inputShells.delete(serial);
                    }
                };
                spawned.once('exit', cleanup);
                spawned.once('error', cleanup);
            } catch {
                return false;
            }
        }
        try {
            child.stdin!.write(`${command}\n`);
            return true;
        } catch {
            this.closeInputSession(serial);
            return false;
        }
    }

    protected terminateInputShell(child: ChildProcess): void {
        try {
            child.stdin?.end();
        } catch {
            // Ignore closed stdin.
        }
        try {
            if (!child.killed && child.exitCode === null) {
                child.kill('SIGTERM');
            }
        } catch {
            // Ignore exited child.
        }
    }

    protected isProcessAlive(pid: number): boolean {
        try {
            process.kill(pid, 0);
            return true;
        } catch {
            return false;
        }
    }

    /** SIGTERM for a process Qaaq started, after checking that the pid still runs an emulator (see `commandLineOfPid`). */
    protected terminateProcess(pid: number | undefined): void {
        if (pid === undefined) {
            return;
        }
        terminateVerifiedEmulatorSync(pid);
    }

}

/** Newest API level installed; google_apis_playstore preferred, then google_apis, then any other tag. */
export function chooseSystemImage(sdk: string, hostArch: string): QaapAndroidSystemImage | undefined {
    const imagesRoot = path.join(sdk, 'system-images');
    if (!isDirectory(imagesRoot)) {
        return undefined;
    }
    const abi = hostArch === 'arm64' ? 'arm64-v8a' : 'x86_64';
    const candidates: QaapAndroidSystemImage[] = [];
    for (const platformDir of fs.readdirSync(imagesRoot)) {
        const match = /^android-(\d+(?:\.\d+)?)$/.exec(platformDir);
        if (!match) {
            continue;
        }
        const platformPath = path.join(imagesRoot, platformDir);
        for (const tag of fs.readdirSync(platformPath)) {
            if (isDirectory(path.join(platformPath, tag, abi))) {
                candidates.push({ api: Number(match[1]), platform: platformDir, tag, abi });
            }
        }
    }
    const tagRank = (tag: string): number => tag === 'google_apis_playstore' ? 0 : tag === 'google_apis' ? 1 : 2;
    candidates.sort((left, right) => right.api - left.api || tagRank(left.tag) - tagRank(right.tag));
    return candidates[0];
}

/** Contents of `Qaaq_Phone.ini`. */
export function renderAvdIni(avdHome: string, image: QaapAndroidSystemImage): string {
    return [
        'avd.ini.encoding=UTF-8',
        `path=${path.join(avdHome, `${QAAQ_OWNED_AVD_NAME}.avd`)}`,
        `path.rel=avd/${QAAQ_OWNED_AVD_NAME}.avd`,
        `target=${image.platform ?? `android-${image.api}`}`,
        ''
    ].join('\n');
}

/** Contents of `Qaaq_Phone.avd/config.ini`: a 1080x2400 phone with Google APIs, GPU auto, 6 GB data partition. */
export function renderAvdConfig(image: QaapAndroidSystemImage): string {
    const arch = image.abi === 'arm64-v8a' ? 'arm64' : 'x86_64';
    const playStore = image.tag === 'google_apis_playstore';
    const tagDisplay = playStore ? 'Google Play' : image.tag === 'google_apis' ? 'Google APIs' : image.tag;
    const sysdir = `system-images/${image.platform ?? `android-${image.api}`}/${image.tag}/${image.abi}/`;
    const lines: [string, string][] = [
        ['AvdId', QAAQ_OWNED_AVD_NAME],
        ['avd.ini.displayname', 'Qaaq Phone'],
        ['abi.type', image.abi],
        ['hw.cpu.arch', arch],
        ['image.sysdir.1', sysdir],
        ['tag.id', image.tag],
        ['tag.display', tagDisplay],
        ['hw.lcd.width', '1080'],
        ['hw.lcd.height', '2400'],
        ['hw.lcd.density', '420'],
        ['hw.keyboard', 'yes'],
        ['hw.gpu.enabled', 'yes'],
        ['hw.gpu.mode', 'auto'],
        ['disk.dataPartition.size', '6G'],
        ['hw.ramSize', '2048'],
        ['PlayStore.enabled', playStore ? 'true' : 'false']
    ];
    return lines.map(([key, value]) => `${key}=${value}`).join('\n') + '\n';
}

function isDirectory(candidate: string): boolean {
    try {
        return fs.statSync(candidate).isDirectory();
    } catch {
        return false;
    }
}

function firstLine(text: string): string {
    return text.split(/\r?\n/).find(line => line.trim().length > 0)?.trim() ?? '';
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Escapes text for `adb shell input text` (spaces become `%s`, shell metacharacters single-quoted). */
function encodeAndroidInputText(text: string): string {
    const cleaned = text.replace(/[\r\n\t]+/g, ' ').replace(/ /g, '%s');
    return shellSingleQuote(cleaned);
}

function shellSingleQuote(value: string): string {
    return `'${value.replace(/'/g, '\'\\\'\'')}'`;
}
