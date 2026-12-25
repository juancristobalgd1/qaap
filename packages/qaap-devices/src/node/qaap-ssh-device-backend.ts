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
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    QAAP_DEVICE_LOCAL_HOST_ID,
    QAAP_OWNED_AVD_NAME_PREFIX,
    QaapDevice,
    QaapDeviceAppAction,
    QaapDeviceAppInfo,
    QaapDeviceError,
    QaapDeviceHost,
    QaapDeviceInputRequest,
    QaapDevicePlatformStatus,
    QaapDeviceRunResponse,
    QaapDeviceSshHostAddRequest,
    QaapDeviceSshHostAddResponse,
    QaapDeviceSshHostConfig,
    QaapDeviceSshHostRemoveResponse
} from '../common/qaap-device-protocol';
import {
    computeAndroidH264Size,
    isSafeDeviceHostId,
    isSafeDeviceId,
    isSafeSshTarget,
    parseAdbDevices,
    parseAdbPmPackagesOutput,
    parseSimctlDevicesJson,
    parseWmSizeOutput,
    quotePosixShellArg
} from '../common/qaap-device-parsers';
import { QaapDeviceCommandRunner } from './qaap-device-command-runner';

const SSH_CONNECT_TIMEOUT_SEC = 10;
const SSH_PROBE_TIMEOUT_MS = 20_000;
const SSH_COMMAND_TIMEOUT_MS = 30_000;
const SSH_BOOT_TIMEOUT_MS = 240_000;
const SSH_MAX_HOSTS = 12;
const SSH_MAX_OUTPUT_CHARS = 32_768;

const REMOTE_INVENTORY_SCRIPT = [
    'echo "===OS==="; uname -s',
    'if [ "$(uname -s)" = "Darwin" ] && command -v xcrun >/dev/null 2>&1; then',
    '  echo "===SIMCTL_OK==="',
    '  echo "===SIMCTL_DEVICES==="; xcrun simctl list devices available -j 2>/dev/null || true',
    '  echo "===SIMCTL_RUNTIMES==="; xcrun simctl list runtimes -j 2>/dev/null || true',
    'fi',
    'SDK="${QAAP_REMOTE_ANDROID_SDK:-}"',
    'for d in "$SDK" "$ANDROID_HOME" "$ANDROID_SDK_ROOT" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do',
    '  if [ -n "$d" ] && [ -x "$d/platform-tools/adb" ] && [ -x "$d/emulator/emulator" ]; then SDK="$d"; break; fi',
    'done',
    'echo "===ANDROID_SDK==="; echo "$SDK"',
    'if [ -n "$SDK" ]; then',
    '  echo "===AVDS==="; "$SDK/emulator/emulator" -list-avds 2>/dev/null || true',
    '  echo "===ADB_DEVICES==="; "$SDK/platform-tools/adb" devices 2>/dev/null || true',
    '  echo "===AVD_MAP==="',
    '  for s in $("$SDK/platform-tools/adb" devices 2>/dev/null | awk \'$2=="device" && /^emulator-/{print $1}\'); do',
    '    n=$("$SDK/platform-tools/adb" -s "$s" emu avd name 2>/dev/null | tr -d "\\r" | awk \'NR==1{print; exit}\')',
    '    [ -n "$n" ] && [ "$n" != "OK" ] && echo "$s=$n"',
    '  done',
    'fi'
].join('\n');

/**
 * Manages remote SSH device hosts (macOS iOS Simulators and macOS/Linux Android Emulators over SSH).
 * Uses `execFile('ssh', ...)` with `BatchMode=yes` and strict argument quoting — never a local shell.
 */
@injectable()
export class QaapSshDeviceBackend {

    @inject(QaapDeviceCommandRunner)
    protected readonly runner: QaapDeviceCommandRunner;

    /** Last discovered remote Android SDK root per host id. */
    protected readonly remoteSdkRoots = new Map<string, string>();

    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }

    protected storePath(): string {
        return path.join(os.homedir(), '.qaap', 'devices', 'ssh-hosts.json');
    }

    /** Returns all configured SSH hosts (saved file + optional `QAAP_DEVICE_SSH_HOSTS` env entries). */
    async listHosts(): Promise<QaapDeviceSshHostConfig[]> {
        const saved = await this.readSavedHosts();
        const fromEnv = this.parseEnvHosts();
        const byId = new Map<string, QaapDeviceSshHostConfig>();
        for (const host of saved) {
            byId.set(host.id, host);
        }
        for (const host of fromEnv) {
            if (!byId.has(host.id)) {
                byId.set(host.id, host);
            }
        }
        return [...byId.values()];
    }

    async getHost(hostId: string): Promise<QaapDeviceSshHostConfig | undefined> {
        const hosts = await this.listHosts();
        return hosts.find(host => host.id === hostId);
    }

    /** Validates, checks SSH reachability, persists atomically (0600) and probes available platforms. */
    async addHost(request: QaapDeviceSshHostAddRequest): Promise<QaapDeviceSshHostAddResponse> {
        const config = this.validateHostInput(request);
        const existing = await this.readSavedHosts();
        if (existing.length >= SSH_MAX_HOSTS && !existing.some(entry => entry.id === config.id)) {
            throw new QaapDeviceError('invalid', `At most ${SSH_MAX_HOSTS} SSH device hosts can be configured.`);
        }
        const check = await this.execSsh(config, 'true', { timeoutMs: SSH_PROBE_TIMEOUT_MS });
        if (check.exitCode !== 0) {
            throw new QaapDeviceError(
                'unavailable',
                `Could not connect to ${config.target} over SSH: ${firstLine(check.stderr) || `exit ${check.exitCode}`}`
            );
        }
        const next = existing.filter(entry => entry.id !== config.id);
        next.push(config);
        await this.writeSavedHosts(next);
        const probed = await this.inventoryHost(config);
        return { host: probed.host, config };
    }

    async removeHost(hostId: string): Promise<QaapDeviceSshHostRemoveResponse> {
        if (!isSafeDeviceHostId(hostId) || hostId === QAAP_DEVICE_LOCAL_HOST_ID) {
            throw new QaapDeviceError('invalid', 'Invalid SSH host id.');
        }
        const existing = await this.readSavedHosts();
        const next = existing.filter(entry => entry.id !== hostId);
        const removed = next.length !== existing.length;
        if (removed) {
            await this.writeSavedHosts(next);
            this.remoteSdkRoots.delete(hostId);
        }
        return { removed, hostId };
    }

    /** Probes remote OS, iOS Simulators and Android Emulators in a single SSH round-trip. */
    async inventoryHost(config: QaapDeviceSshHostConfig): Promise<{ host: QaapDeviceHost; devices: QaapDevice[] }> {
        const prefix = config.androidSdkRoot
            ? `QAAP_REMOTE_ANDROID_SDK=${quotePosixShellArg(config.androidSdkRoot)} `
            : '';
        const result = await this.execSsh(config, `${prefix}sh -lc ${quotePosixShellArg(REMOTE_INVENTORY_SCRIPT)}`, {
            timeoutMs: SSH_PROBE_TIMEOUT_MS
        });
        if (result.exitCode !== 0) {
            const reason = firstLine(result.stderr) || `SSH exited ${result.exitCode}`;
            return {
                host: {
                    id: config.id,
                    label: config.label,
                    kind: 'ssh',
                    target: this.formatTarget(config),
                    platforms: [
                        { platform: 'ios', available: false, detail: `SSH unavailable: ${reason}` },
                        { platform: 'android', available: false, detail: `SSH unavailable: ${reason}` }
                    ]
                },
                devices: []
            };
        }
        return this.parseInventoryOutput(config, String(result.stdout));
    }

    async boot(config: QaapDeviceSshHostConfig, device: QaapDevice, token: string): Promise<{ device: QaapDevice; alreadyRunning: boolean }> {
        if (device.platform === 'ios') {
            const cmd = `xcrun simctl boot ${quotePosixShellArg(device.id)} 2>&1 || true; xcrun simctl bootstatus ${quotePosixShellArg(device.id)} -b`;
            const res = await this.execSsh(config, cmd, { timeoutMs: SSH_BOOT_TIMEOUT_MS });
            if (res.exitCode !== 0) {
                throw new QaapDeviceError('failed', `Remote iOS boot failed: ${firstLine(res.stderr || String(res.stdout)) || `exit ${res.exitCode}`}`);
            }
            const alreadyRunning = /current state:\s*Booted/i.test(`${res.stdout}\n${res.stderr}`);
            return { device: { ...device, booted: true }, alreadyRunning };
        }
        const sdk = await this.resolveRemoteSdk(config);
        const adb = quotePosixShellArg(`${sdk}/platform-tools/adb`);
        const emu = quotePosixShellArg(`${sdk}/emulator/emulator`);
        const avd = quotePosixShellArg(device.id);
        const ownerProp = quotePosixShellArg(`qaap.owner=${token}`);
        const bootScript = [
            `for s in $(${adb} devices | awk '$2=="device" && /^emulator-/{print $1}'); do`,
            `  n=$(${adb} -s "$s" emu avd name 2>/dev/null | tr -d "\\r" | awk 'NR==1{print; exit}')`,
            `  if [ "$n" = ${avd} ]; then`,
            `    ${adb} -s "$s" shell 'svc power stayon true; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard' >/dev/null 2>&1 || true`,
            '    echo "ALREADY:$s"; exit 0',
            '  fi',
            'done',
            `nohup ${emu} -avd ${avd} -no-window -no-audio -no-boot-anim -no-metrics -no-snapshot-save -skip-adb-auth -prop ${ownerProp} >/dev/null 2>&1 </dev/null &`,
            'for i in $(seq 1 180); do',
            `  for s in $(${adb} devices | awk '$2=="device" && /^emulator-/{print $1}'); do`,
            `    n=$(${adb} -s "$s" emu avd name 2>/dev/null | tr -d "\\r" | awk 'NR==1{print; exit}')`,
            `    if [ "$n" = ${avd} ]; then`,
            `      b=$(${adb} -s "$s" shell getprop sys.boot_completed 2>/dev/null | tr -d "\\r")`,
            '      if [ "$b" = "1" ]; then',
            `        ${adb} -s "$s" shell 'svc power stayon true; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard' >/dev/null 2>&1 || true`,
            '        echo "BOOTED:$s"; exit 0',
            '      fi',
            '    fi',
            '  done',
            '  sleep 1',
            'done',
            'echo "TIMEOUT" >&2; exit 1'
        ].join('\n');
        const res = await this.execSsh(config, `sh -lc ${quotePosixShellArg(bootScript)}`, { timeoutMs: SSH_BOOT_TIMEOUT_MS });
        const out = String(res.stdout).trim();
        const match = /^(ALREADY|BOOTED):(emulator-\d+)$/m.exec(out);
        if (res.exitCode !== 0 || !match) {
            throw new QaapDeviceError('failed', `Remote Android boot failed: ${firstLine(res.stderr || out) || `exit ${res.exitCode}`}`);
        }
        return {
            device: { ...device, booted: true, serial: match[2] },
            alreadyRunning: match[1] === 'ALREADY'
        };
    }

    async shutdown(config: QaapDeviceSshHostConfig, device: QaapDevice): Promise<boolean> {
        if (device.platform === 'ios') {
            const res = await this.execSsh(config, `xcrun simctl shutdown ${quotePosixShellArg(device.id)}`, { timeoutMs: SSH_COMMAND_TIMEOUT_MS });
            return res.exitCode === 0 || /current state:\s*Shutdown/i.test(`${res.stdout}\n${res.stderr}`);
        }
        if (!device.serial) {
            return false;
        }
        const sdk = await this.resolveRemoteSdk(config);
        const adb = quotePosixShellArg(`${sdk}/platform-tools/adb`);
        const res = await this.execSsh(config, `${adb} -s ${quotePosixShellArg(device.serial)} emu kill`, { timeoutMs: SSH_COMMAND_TIMEOUT_MS });
        return res.exitCode === 0;
    }

    async screenshot(
        config: QaapDeviceSshHostConfig,
        device: QaapDevice,
        format: 'png' | 'jpeg'
    ): Promise<{ data: Buffer; mimeType: 'image/png' | 'image/jpeg' }> {
        if (device.platform === 'ios') {
            const type = format === 'jpeg' ? 'jpeg' : 'png';
            const res = await this.execSsh(
                config,
                `xcrun simctl io ${quotePosixShellArg(device.id)} screenshot --type=${type} -`,
                { binary: true, timeoutMs: SSH_COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }
            );
            const data = res.stdout as Buffer;
            if (res.exitCode !== 0 || data.length === 0) {
                throw new QaapDeviceError('failed', `Remote screenshot failed: ${firstLine(res.stderr) || `exit ${res.exitCode}`}`);
            }
            return { data, mimeType: type === 'jpeg' ? 'image/jpeg' : 'image/png' };
        }
        if (!device.serial) {
            throw new QaapDeviceError('unavailable', `The remote Android emulator ${device.id} is not running.`);
        }
        const sdk = await this.resolveRemoteSdk(config);
        const adb = quotePosixShellArg(`${sdk}/platform-tools/adb`);
        const res = await this.execSsh(
            config,
            `${adb} -s ${quotePosixShellArg(device.serial)} exec-out screencap -p`,
            { binary: true, timeoutMs: SSH_COMMAND_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 }
        );
        const data = res.stdout as Buffer;
        if (res.exitCode !== 0 || data.length === 0) {
            throw new QaapDeviceError('failed', `Remote Android screenshot failed: ${firstLine(res.stderr) || `exit ${res.exitCode}`}`);
        }
        return { data, mimeType: 'image/png' };
    }

    async screenSize(config: QaapDeviceSshHostConfig, serial: string): Promise<{ width: number; height: number } | undefined> {
        const sdk = await this.resolveRemoteSdk(config);
        const adb = quotePosixShellArg(`${sdk}/platform-tools/adb`);
        const res = await this.execSsh(config, `${adb} -s ${quotePosixShellArg(serial)} shell wm size`, { timeoutMs: 10_000 });
        if (res.exitCode !== 0) {
            return undefined;
        }
        return parseWmSizeOutput(String(res.stdout));
    }

    /** Spawns `adb exec-out screenrecord --output-format=h264 -` over SSH for high-FPS remote Android streaming. */
    async spawnAndroidH264Stream(
        config: QaapDeviceSshHostConfig,
        serial: string,
        options?: { readonly width?: number; readonly height?: number; readonly maxEdge?: number; readonly bitRate?: number }
    ): Promise<ChildProcess> {
        const sdk = await this.resolveRemoteSdk(config);
        const bitRate = Math.max(500_000, Math.min(12_000_000, Math.round(options?.bitRate ?? 4_000_000)));
        const sized = options?.width && options?.height
            ? computeAndroidH264Size(options.width, options.height, options.maxEdge ?? 960)
            : undefined;
        const sizeArg = sized ? ` --size ${sized.width}x${sized.height}` : '';
        const remoteCmd = `${quotePosixShellArg(`${sdk}/platform-tools/adb`)} -s ${quotePosixShellArg(serial)} exec-out screenrecord --output-format=h264 --bit-rate ${bitRate}${sizeArg} -`;
        const sshArgs = this.buildSshArgs(config, remoteCmd);
        return spawn('ssh', sshArgs, {
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true
        });
    }

    async input(
        config: QaapDeviceSshHostConfig,
        device: QaapDevice,
        request: QaapDeviceInputRequest,
        size: { readonly width: number; readonly height: number } | undefined
    ): Promise<void> {
        if (device.platform === 'android') {
            if (!device.serial) {
                throw new QaapDeviceError('unavailable', `The remote Android emulator ${device.id} is not running.`);
            }
            const sdk = await this.resolveRemoteSdk(config);
            const adb = quotePosixShellArg(`${sdk}/platform-tools/adb`);
            const serial = quotePosixShellArg(device.serial);
            const remote = this.buildAndroidInputCommand(adb, serial, request, size);
            if (!remote) {
                return;
            }
            const res = await this.execSsh(config, remote, { timeoutMs: SSH_COMMAND_TIMEOUT_MS });
            if (res.exitCode !== 0) {
                throw new QaapDeviceError('failed', `Remote Android input failed: ${firstLine(res.stderr) || `exit ${res.exitCode}`}`);
            }
            return;
        }
        // Remote iOS: simctl handles openUrl & appearance directly; pointer/keyboard actions use remote agent-device.
        if (request.kind === 'openUrl') {
            const res = await this.execSsh(config, `xcrun simctl openurl ${quotePosixShellArg(device.id)} ${quotePosixShellArg(request.url)}`, { timeoutMs: SSH_COMMAND_TIMEOUT_MS });
            if (res.exitCode !== 0) {
                throw new QaapDeviceError('failed', `Remote openUrl failed: ${firstLine(res.stderr) || `exit ${res.exitCode}`}`);
            }
            return;
        }
        if (request.kind === 'appearance') {
            const mode = request.mode === 'toggle' ? 'dark' : request.mode;
            const res = await this.execSsh(config, `xcrun simctl ui ${quotePosixShellArg(device.id)} appearance ${mode}`, { timeoutMs: SSH_COMMAND_TIMEOUT_MS });
            if (res.exitCode !== 0) {
                throw new QaapDeviceError('failed', `Remote appearance failed: ${firstLine(res.stderr) || `exit ${res.exitCode}`}`);
            }
            return;
        }
        if (request.kind === 'openSettings') {
            const res = await this.execSsh(config, `xcrun simctl launch ${quotePosixShellArg(device.id)} com.apple.Preferences`, { timeoutMs: SSH_COMMAND_TIMEOUT_MS });
            if (res.exitCode !== 0) {
                throw new QaapDeviceError('failed', `Remote openSettings failed: ${firstLine(res.stderr) || `exit ${res.exitCode}`}`);
            }
            return;
        }
        const agentArgs = this.buildIosAgentInputArgs(device, request, size);
        if (!agentArgs) {
            return;
        }
        const runRes = await this.runAgentDevice(config, device, agentArgs, SSH_COMMAND_TIMEOUT_MS);
        if (runRes.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Remote iOS input failed: ${firstLine(runRes.stderr || runRes.stdout) || `exit ${runRes.exitCode}`}`);
        }
    }

    async runAgentDevice(
        config: QaapDeviceSshHostConfig,
        device: QaapDevice,
        args: readonly string[],
        timeoutMs = 60_000
    ): Promise<QaapDeviceRunResponse> {
        const remoteArgs = [
            'agent-device',
            '--platform', device.platform,
            ...(device.platform === 'ios' ? ['--udid', device.id] : ['--serial', device.serial ?? device.id]),
            '--session', `qaaq-${device.id}`,
            ...args
        ];
        const remoteCmd = remoteArgs.map(quotePosixShellArg).join(' ');
        const res = await this.execSsh(config, remoteCmd, { timeoutMs });
        const rawOut = String(res.stdout);
        const rawErr = res.stderr;
        const truncated = rawOut.length > SSH_MAX_OUTPUT_CHARS || rawErr.length > SSH_MAX_OUTPUT_CHARS;
        return {
            exitCode: res.exitCode,
            stdout: rawOut.slice(0, SSH_MAX_OUTPUT_CHARS),
            stderr: rawErr.slice(0, SSH_MAX_OUTPUT_CHARS),
            truncated
        };
    }

    buildCommand(config: QaapDeviceSshHostConfig, device: QaapDevice): string {
        const remoteArgs = [
            'agent-device',
            '--platform', device.platform,
            ...(device.platform === 'ios' ? ['--udid', device.id] : ['--serial', device.serial ?? device.id]),
            '--session', `qaaq-${device.id}`
        ];
        const sshArgs = this.buildSshArgs(config, remoteArgs.map(quotePosixShellArg).join(' '));
        return ['ssh', ...sshArgs.map(quotePosixShellArg)].join(' ');
    }

    async listApps(config: QaapDeviceSshHostConfig, device: QaapDevice): Promise<QaapDeviceAppInfo[]> {
        if (device.platform === 'android') {
            if (!device.serial) {
                return [];
            }
            const sdk = await this.resolveRemoteSdk(config);
            const adb = quotePosixShellArg(`${sdk}/platform-tools/adb`);
            const res = await this.execSsh(config, `${adb} -s ${quotePosixShellArg(device.serial)} shell pm list packages -3`, { timeoutMs: SSH_COMMAND_TIMEOUT_MS });
            return res.exitCode === 0 ? parseAdbPmPackagesOutput(String(res.stdout)) : [];
        }
        return [];
    }

    async appAction(config: QaapDeviceSshHostConfig, device: QaapDevice, appId: string, action: QaapDeviceAppAction): Promise<void> {
        if (device.platform === 'ios') {
            const udid = quotePosixShellArg(device.id);
            const id = quotePosixShellArg(appId);
            const cmd = action === 'terminate'
                ? `xcrun simctl terminate ${udid} ${id}`
                : action === 'relaunch'
                    ? `xcrun simctl terminate ${udid} ${id} 2>/dev/null || true; xcrun simctl launch ${udid} ${id}`
                    : `xcrun simctl launch ${udid} ${id}`;
            const res = await this.execSsh(config, cmd, { timeoutMs: SSH_COMMAND_TIMEOUT_MS });
            if (res.exitCode !== 0) {
                throw new QaapDeviceError('failed', `Remote app ${action} failed: ${firstLine(res.stderr) || `exit ${res.exitCode}`}`);
            }
            return;
        }
        if (!device.serial) {
            throw new QaapDeviceError('unavailable', `The remote Android emulator ${device.id} is not running.`);
        }
        const sdk = await this.resolveRemoteSdk(config);
        const adb = quotePosixShellArg(`${sdk}/platform-tools/adb`);
        const serial = quotePosixShellArg(device.serial);
        const pkg = quotePosixShellArg(appId);
        const cmd = action === 'terminate'
            ? `${adb} -s ${serial} shell am force-stop ${pkg}`
            : action === 'relaunch'
                ? `${adb} -s ${serial} shell am force-stop ${pkg} && ${adb} -s ${serial} shell monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`
                : `${adb} -s ${serial} shell monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`;
        const res = await this.execSsh(config, cmd, { timeoutMs: SSH_COMMAND_TIMEOUT_MS });
        if (res.exitCode !== 0) {
            throw new QaapDeviceError('failed', `Remote Android app ${action} failed: ${firstLine(res.stderr) || `exit ${res.exitCode}`}`);
        }
    }

    // ---- helpers ----------------------------------------------------------

    protected buildSshArgs(config: QaapDeviceSshHostConfig, remoteCommand: string): string[] {
        const args = [
            '-o', 'BatchMode=yes',
            '-o', `ConnectTimeout=${SSH_CONNECT_TIMEOUT_SEC}`,
            '-o', 'ServerAliveInterval=15',
            '-o', 'ServerAliveCountMax=3',
            '-o', 'StrictHostKeyChecking=accept-new'
        ];
        if (config.port !== undefined) {
            args.push('-p', String(config.port));
        }
        if (config.identityFile) {
            args.push('-i', config.identityFile);
        }
        args.push('--', config.target, remoteCommand);
        return args;
    }

    protected execSsh(
        config: QaapDeviceSshHostConfig,
        remoteCommand: string,
        options: { readonly timeoutMs?: number; readonly binary?: boolean; readonly maxBuffer?: number } = {}
    ): ReturnType<QaapDeviceCommandRunner['run']> {
        return this.runner.run('ssh', this.buildSshArgs(config, remoteCommand), options);
    }

    protected async resolveRemoteSdk(config: QaapDeviceSshHostConfig): Promise<string> {
        if (config.androidSdkRoot) {
            return config.androidSdkRoot;
        }
        const cached = this.remoteSdkRoots.get(config.id);
        if (cached) {
            return cached;
        }
        const res = await this.execSsh(
            config,
            'sh -lc \'for d in "$ANDROID_HOME" "$ANDROID_SDK_ROOT" "$HOME/Library/Android/sdk" "$HOME/Android/Sdk"; do if [ -n "$d" ] && [ -x "$d/platform-tools/adb" ]; then echo "$d"; exit 0; fi; done; exit 1\'',
            { timeoutMs: 10_000 }
        );
        const found = String(res.stdout).trim().split(/\r?\n/)[0]?.trim();
        if (res.exitCode !== 0 || !found) {
            throw new QaapDeviceError('unavailable', `The Android SDK was not found on SSH host ${config.label}.`);
        }
        this.remoteSdkRoots.set(config.id, found);
        return found;
    }

    protected parseInventoryOutput(config: QaapDeviceSshHostConfig, raw: string): { host: QaapDeviceHost; devices: QaapDevice[] } {
        const sections = splitSections(raw);
        const remoteOs = (sections.get('OS') ?? '').trim();
        const simctlOk = sections.has('SIMCTL_OK');
        const androidSdk = (sections.get('ANDROID_SDK') ?? '').trim();
        if (androidSdk) {
            this.remoteSdkRoots.set(config.id, androidSdk);
        }
        const devices: QaapDevice[] = [];
        const platforms: QaapDevicePlatformStatus[] = [];
        if (remoteOs === 'Darwin' && simctlOk) {
            platforms.push({ platform: 'ios', available: true });
            const iosDevices = parseSimctlDevicesJson(sections.get('SIMCTL_DEVICES') ?? '', sections.get('SIMCTL_RUNTIMES'));
            for (const device of iosDevices) {
                devices.push({ ...device, hostId: config.id });
            }
        } else {
            platforms.push({
                platform: 'ios',
                available: false,
                detail: remoteOs === 'Darwin' ? 'Xcode simctl was not found on this host.' : `iOS Simulators require macOS (host is ${remoteOs || 'unknown'}).`
            });
        }
        if (androidSdk) {
            platforms.push({ platform: 'android', available: true });
            const avds = (sections.get('AVDS') ?? '')
                .split(/\r?\n/)
                .map(line => line.trim())
                .filter(line => line.length > 0 && isSafeDeviceId(line));
            const onlineSerials = new Set(
                parseAdbDevices(sections.get('ADB_DEVICES') ?? '')
                    .filter(entry => entry.state === 'device')
                    .map(entry => entry.serial)
            );
            const serialByAvd = new Map<string, string>();
            for (const line of (sections.get('AVD_MAP') ?? '').split(/\r?\n/)) {
                const eq = line.indexOf('=');
                if (eq > 0) {
                    const serial = line.slice(0, eq).trim();
                    const avd = line.slice(eq + 1).trim();
                    if (onlineSerials.has(serial) && avd) {
                        serialByAvd.set(avd, serial);
                    }
                }
            }
            for (const avd of avds) {
                const serial = serialByAvd.get(avd);
                devices.push({
                    hostId: config.id,
                    id: avd,
                    platform: 'android',
                    name: avd.replace(/_/g, ' '),
                    booted: serial !== undefined,
                    serial,
                    ownedByQaaq: avd.startsWith(QAAP_OWNED_AVD_NAME_PREFIX)
                });
            }
        } else {
            platforms.push({ platform: 'android', available: false, detail: 'Android SDK was not found on this host.' });
        }
        return {
            host: {
                id: config.id,
                label: config.label,
                kind: 'ssh',
                target: this.formatTarget(config),
                platforms
            },
            devices
        };
    }

    protected buildAndroidInputCommand(
        adb: string,
        serial: string,
        request: QaapDeviceInputRequest,
        size: { readonly width: number; readonly height: number } | undefined
    ): string | undefined {
        const w = size?.width ?? 1080;
        const h = size?.height ?? 2400;
        switch (request.kind) {
            case 'tap':
                return `${adb} -s ${serial} shell input tap ${Math.round(request.x * w)} ${Math.round(request.y * h)}`;
            case 'swipe': {
                const ms = typeof request.durationMs === 'number' && Number.isFinite(request.durationMs)
                    ? Math.max(40, Math.min(2000, Math.round(request.durationMs)))
                    : 180;
                return `${adb} -s ${serial} shell input swipe ${Math.round(request.x1 * w)} ${Math.round(request.y1 * h)} ${Math.round(request.x2 * w)} ${Math.round(request.y2 * h)} ${ms}`;
            }
            case 'home':
                return `${adb} -s ${serial} shell input keyevent KEYCODE_HOME`;
            case 'back':
                return `${adb} -s ${serial} shell input keyevent KEYCODE_BACK`;
            case 'text': {
                const escaped = request.text.replace(/ /g, '%s');
                const base = `${adb} -s ${serial} shell input text ${quotePosixShellArg(escaped)}`;
                return request.submit ? `${base} && ${adb} -s ${serial} shell input keyevent KEYCODE_ENTER` : base;
            }
            case 'key': {
                const code = request.key === 'enter' ? 'KEYCODE_ENTER'
                    : request.key === 'backspace' ? 'KEYCODE_DEL'
                        : request.key === 'wake' ? 'KEYCODE_WAKEUP'
                            : 'KEYCODE_SLEEP';
                return `${adb} -s ${serial} shell input keyevent ${code}`;
            }
            case 'appearance': {
                const night = request.mode === 'dark' ? 'yes' : 'no';
                return `${adb} -s ${serial} shell cmd uimode night ${night}`;
            }
            case 'openUrl':
                return `${adb} -s ${serial} shell am start -a android.intent.action.VIEW -d ${quotePosixShellArg(request.url)}`;
            case 'openSettings':
                return `${adb} -s ${serial} shell am start -a android.settings.SETTINGS`;
            default:
                return undefined;
        }
    }

    protected buildIosAgentInputArgs(
        device: QaapDevice,
        request: QaapDeviceInputRequest,
        size: { readonly width: number; readonly height: number } | undefined
    ): string[] | undefined {
        const w = size?.width ?? 1179;
        const h = size?.height ?? 2556;
        const scale = /ipad/i.test(device.name) ? 2 : 3;
        switch (request.kind) {
            case 'tap':
                return ['press', String(Math.round((request.x * w) / scale)), String(Math.round((request.y * h) / scale))];
            case 'swipe': {
                const ms = typeof request.durationMs === 'number' && Number.isFinite(request.durationMs)
                    ? Math.max(40, Math.min(2000, Math.round(request.durationMs)))
                    : 180;
                return [
                    'swipe',
                    String(Math.round((request.x1 * w) / scale)),
                    String(Math.round((request.y1 * h) / scale)),
                    String(Math.round((request.x2 * w) / scale)),
                    String(Math.round((request.y2 * h) / scale)),
                    String(ms)
                ];
            }
            case 'home':
                return ['home'];
            case 'back':
                return ['back'];
            case 'text':
                return ['type', request.text];
            case 'key':
                return request.key === 'enter' ? ['keyboard', 'enter']
                    : request.key === 'backspace' ? ['keyboard', 'backspace']
                        : request.key === 'lock' ? ['lock']
                            : undefined;
            default:
                return undefined;
        }
    }

    protected validateHostInput(request: QaapDeviceSshHostAddRequest): QaapDeviceSshHostConfig {
        const label = typeof request.label === 'string' ? request.label.trim() : '';
        if (!label || label.length > 80) {
            throw new QaapDeviceError('invalid', 'Host label must be 1 to 80 characters.');
        }
        const target = typeof request.target === 'string' ? request.target.trim() : '';
        if (!isSafeSshTarget(target)) {
            throw new QaapDeviceError('invalid', 'SSH target must be a valid host or user@host without spaces or shell characters.');
        }
        const rawId = typeof request.id === 'string' && request.id.trim().length > 0
            ? request.id.trim()
            : slugifyHostId(label || target);
        if (!isSafeDeviceHostId(rawId) || rawId === QAAP_DEVICE_LOCAL_HOST_ID) {
            throw new QaapDeviceError('invalid', 'SSH host id must be alphanumeric (and cannot be "local").');
        }
        let port: number | undefined;
        if (request.port !== undefined) {
            if (!Number.isInteger(request.port) || request.port < 1 || request.port > 65535) {
                throw new QaapDeviceError('invalid', 'SSH port must be an integer between 1 and 65535.');
            }
            port = request.port;
        }
        const identityFile = typeof request.identityFile === 'string' && request.identityFile.trim().length > 0
            ? request.identityFile.trim()
            : undefined;
        if (identityFile && (identityFile.startsWith('-') || /[\r\n\0]/.test(identityFile))) {
            throw new QaapDeviceError('invalid', 'identityFile is not a valid path.');
        }
        const androidSdkRoot = typeof request.androidSdkRoot === 'string' && request.androidSdkRoot.trim().length > 0
            ? request.androidSdkRoot.trim()
            : undefined;
        if (androidSdkRoot && (!androidSdkRoot.startsWith('/') || /[\r\n\0]/.test(androidSdkRoot))) {
            throw new QaapDeviceError('invalid', 'androidSdkRoot must be an absolute POSIX path.');
        }
        return {
            id: rawId,
            label,
            target,
            ...(port !== undefined ? { port } : {}),
            ...(identityFile !== undefined ? { identityFile } : {}),
            ...(androidSdkRoot !== undefined ? { androidSdkRoot } : {})
        };
    }

    protected formatTarget(config: QaapDeviceSshHostConfig): string {
        return config.port !== undefined && config.port !== 22 ? `${config.target}:${config.port}` : config.target;
    }

    protected async readSavedHosts(): Promise<QaapDeviceSshHostConfig[]> {
        try {
            const raw = await fs.promises.readFile(this.storePath(), 'utf8');
            const parsed = JSON.parse(raw) as unknown;
            if (!Array.isArray(parsed)) {
                return [];
            }
            const valid: QaapDeviceSshHostConfig[] = [];
            for (const entry of parsed) {
                if (typeof entry === 'object' && entry !== null) {
                    try {
                        valid.push(this.validateHostInput(entry as QaapDeviceSshHostAddRequest));
                    } catch {
                        // Skip malformed persisted entries.
                    }
                }
            }
            return valid;
        } catch {
            return [];
        }
    }

    protected async writeSavedHosts(hosts: readonly QaapDeviceSshHostConfig[]): Promise<void> {
        const target = this.storePath();
        const dir = path.dirname(target);
        await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
        const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
        await fs.promises.writeFile(tmp, `${JSON.stringify(hosts, undefined, 2)}\n`, { mode: 0o600 });
        await fs.promises.rename(tmp, target);
    }

    /** Parses `QAAP_DEVICE_SSH_HOSTS` (JSON array or comma-separated `id=user@host[:port]`). */
    protected parseEnvHosts(): QaapDeviceSshHostConfig[] {
        const raw = this.env().QAAP_DEVICE_SSH_HOSTS?.trim();
        if (!raw) {
            return [];
        }
        const results: QaapDeviceSshHostConfig[] = [];
        if (raw.startsWith('[')) {
            try {
                const parsed = JSON.parse(raw) as unknown;
                if (Array.isArray(parsed)) {
                    for (const item of parsed) {
                        if (typeof item === 'object' && item !== null) {
                            try {
                                results.push(this.validateHostInput(item as QaapDeviceSshHostAddRequest));
                            } catch {
                                // Ignore invalid env entry.
                            }
                        }
                    }
                }
            } catch {
                // Ignore invalid JSON.
            }
            return results;
        }
        for (const token of raw.split(',').map(part => part.trim()).filter(Boolean)) {
            const eq = token.indexOf('=');
            const id = eq > 0 ? token.slice(0, eq).trim() : undefined;
            let dest = eq > 0 ? token.slice(eq + 1).trim() : token;
            let port: number | undefined;
            const colon = dest.lastIndexOf(':');
            if (colon > 0 && /^\d+$/.test(dest.slice(colon + 1))) {
                port = Number(dest.slice(colon + 1));
                dest = dest.slice(0, colon);
            }
            try {
                results.push(this.validateHostInput({ id, label: id ?? dest, target: dest, port }));
            } catch {
                // Ignore invalid token.
            }
        }
        return results;
    }
}

function splitSections(raw: string): Map<string, string> {
    const map = new Map<string, string>();
    let currentKey: string | undefined;
    let lines: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
        const marker = /^===([A-Z0-9_]+)===$/.exec(line.trim());
        if (marker) {
            if (currentKey !== undefined) {
                map.set(currentKey, lines.join('\n'));
            }
            currentKey = marker[1];
            lines = [];
        } else if (currentKey !== undefined) {
            lines.push(line);
        }
    }
    if (currentKey !== undefined) {
        map.set(currentKey, lines.join('\n'));
    }
    return map;
}

function slugifyHostId(source: string): string {
    const slug = source.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 62);
    return slug && slug !== QAAP_DEVICE_LOCAL_HOST_ID ? slug : `ssh-${slug || 'host'}`;
}

function firstLine(text: string): string {
    return text.trim().split(/\r?\n/)[0]?.trim() ?? '';
}
