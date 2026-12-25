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
import { execFileSync } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    QAAP_DEVICE_RUN_MAX_TIMEOUT_MS,
    QaapDevice,
    QaapDeviceError
} from '../common/qaap-device-protocol';
import { QAAP_DEVICE_FLOW_BATCH_COMMANDS, QaapDeviceBatchStep } from '../common/qaap-device-flow';
import { shellQuote, validateAgentDeviceArgs } from '../common/qaap-device-parsers';
import { QaapDeviceCommandRunner } from './qaap-device-command-runner';

/** Largest stdout / stderr kept from one `device_run`, in characters. */
export const QAAP_AGENT_DEVICE_OUTPUT_LIMIT = 60_000;
const DEFAULT_RUN_TIMEOUT_MS = 240_000;
const MIN_RUN_TIMEOUT_MS = 1_000;
const CLOSE_TIMEOUT_MS = 30_000;
const DAEMON_IDLE_MS = '600000';
/** Room for a whole batch or snapshot JSON. The JSON is parsed before the text is truncated for display. */
const JSON_MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const SNAPSHOT_TIMEOUT_MS = 60_000;
/** The only host environment variables agent-device receives (see `minimalEnvironment`). */
const FORWARDED_ENVIRONMENT_NAMES: readonly string[] = Object.freeze([
    'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER', 'DEVELOPER_DIR', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_AVD_HOME'
]);

/** One agent-device call run with `--json`. `json` is undefined when stdout is not JSON (a crash, a timeout). */
export interface QaapAgentDeviceJsonOutput {
    readonly exitCode: number;
    readonly json?: unknown;
    /** Truncated like {@link QaapAgentDeviceRunOutput.stdout}; use `json` for the full result. */
    readonly stdout: string;
    readonly stderr: string;
}

export interface QaapAgentDeviceRunOutput {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly truncated: boolean;
}

/**
 * The agent-device CLI shipped as the `agent-device` npm dependency. Every call pins a device and one agent-device
 * session per device (`qaaq-<8 hex of sha1(deviceId)>`), with a state dir owned by Qaaq. Runs with execFile only.
 */
@injectable()
export class QaapAgentDeviceCli {

    @inject(QaapDeviceCommandRunner)
    protected readonly runner: QaapDeviceCommandRunner;

    /** The stale-daemon check runs once per process, before the first agent-device call. */
    protected staleDaemonChecked = false;

    /** Overridable in tests. */
    protected stateDirectory(): string {
        return path.join(os.homedir(), '.qaap', 'devices', 'agent-device');
    }

    /**
     * Absolute path of the bundled CLI, or `undefined` when the dependency is not installed. The package's `exports`
     * map has no `require` entry, so it is located through the module search paths rather than `require.resolve`.
     */
    binPath(): string | undefined {
        const searchPaths = require.resolve.paths('agent-device') ?? [];
        const packageDirectory = searchPaths
            .map(directory => path.join(directory, 'agent-device'))
            .find(candidate => fs.existsSync(path.join(candidate, 'package.json')));
        if (!packageDirectory) {
            return undefined;
        }
        try {
            const pkg = JSON.parse(fs.readFileSync(path.join(packageDirectory, 'package.json'), 'utf8')) as { bin?: string | Record<string, string> };
            const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.['agent-device'];
            return bin ? path.join(packageDirectory, bin) : undefined;
        } catch {
            return undefined;
        }
    }

    isAvailable(): boolean {
        const bin = this.binPath();
        return bin !== undefined && fs.existsSync(bin);
    }

    /**
     * The one working directory every agent-device call runs in. agent-device scopes sessions and device claims to
     * the caller's workspace (cwd / git worktree): calls from different directories would fight over the same device
     * with DEVICE_IN_USE, so Qaaq never runs it from the task's cwd.
     */
    workspaceDirectory(): string {
        const directory = path.join(path.dirname(this.stateDirectory()), 'workspace');
        fs.mkdirSync(directory, { recursive: true });
        return directory;
    }

    /**
     * Makes the agent's relative path arguments absolute against the task cwd (calls run in
     * {@link workspaceDirectory}): `./x`, `../x`, and bare names of files that exist in the cwd. Flags, refs (`@e3`),
     * bundle ids and free text are left alone. The result is still checked by `validateAgentDeviceArgs`.
     */
    absolutizeArgs(args: readonly string[], cwd: string | undefined): string[] {
        if (!cwd) {
            return [...args];
        }
        return args.map((arg, index) => {
            if (index === 0 || arg.startsWith('-') || arg.startsWith('@') || arg.includes('://') || path.isAbsolute(arg)) {
                return arg;
            }
            if (arg.startsWith('./') || arg.startsWith('../')) {
                return path.resolve(cwd, arg);
            }
            if (!/\s/.test(arg) && arg.length <= 1024 && fs.existsSync(path.join(cwd, arg))) {
                return path.resolve(cwd, arg);
            }
            return arg;
        });
    }

    /** Session name for a device: one agent-device session per device. */
    sessionName(deviceId: string): string {
        return `qaaq-${createHash('sha1').update(deviceId).digest('hex').slice(0, 8)}`;
    }

    /**
     * Full shell command running agent-device pinned to this device and its session. Every part is quoted. In an
     * Electron process the node binary runs with ELECTRON_RUN_AS_NODE=1.
     */
    buildCommand(device: QaapDevice): string {
        const bin = this.requireBin();
        const node = this.nodeCommand();
        // Only what the agent's own shell lacks: the AGENT_DEVICE_* state (and ELECTRON_RUN_AS_NODE). Its PATH/HOME stay its own.
        const variables = { ...(node.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}), ...this.environment() };
        const assignments = Object.entries(variables).map(([key, value]) => `${key}=${shellQuote(value)}`);
        return [
            'cd',
            shellQuote(this.workspaceDirectory()),
            '&&',
            ...assignments,
            shellQuote(node.command),
            shellQuote(bin),
            ...this.selectors(device)
        ].join(' ');
    }

    /** Runs one agent-device command for a device. Arguments are checked first; the output is truncated. */
    async run(device: QaapDevice, args: readonly string[], cwd: string | undefined, timeoutMs?: number): Promise<QaapAgentDeviceRunOutput> {
        const checked = validateAgentDeviceArgs(this.absolutizeArgs(args, cwd), cwd);
        if (!checked.ok) {
            throw new QaapDeviceError('invalid', checked.message);
        }
        if (timeoutMs !== undefined && timeoutMs > QAAP_DEVICE_RUN_MAX_TIMEOUT_MS) {
            throw new QaapDeviceError('invalid', `timeoutMs must be at most ${QAAP_DEVICE_RUN_MAX_TIMEOUT_MS} (5 minutes).`);
        }
        const timeout = Math.max(MIN_RUN_TIMEOUT_MS, timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
        const result = await this.execute(device, checked.args, timeout);
        const stdout = String(result.stdout);
        const stderr = result.stderr;
        const truncated = stdout.length > QAAP_AGENT_DEVICE_OUTPUT_LIMIT || stderr.length > QAAP_AGENT_DEVICE_OUTPUT_LIMIT;
        return {
            exitCode: result.exitCode,
            stdout: stdout.slice(0, QAAP_AGENT_DEVICE_OUTPUT_LIMIT),
            stderr: stderr.slice(0, QAAP_AGENT_DEVICE_OUTPUT_LIMIT),
            truncated
        };
    }

    /**
     * One `batch` request for a device: the steps go to a private 0600 file in Qaaq's own temp directory, deleted
     * afterwards. `device_run` keeps refusing `batch`; only this path runs it. The steps are whatever the flow
     * translator built, so no agent field reaches agent-device.
     */
    async runBatchInternal(
        device: QaapDevice,
        steps: readonly QaapDeviceBatchStep[],
        timeoutMs: number
    ): Promise<QaapAgentDeviceJsonOutput> {
        const refused = steps.find(step => !QAAP_DEVICE_FLOW_BATCH_COMMANDS.includes(step.command));
        if (refused) {
            throw new QaapDeviceError('invalid', `"${refused.command}" is not a flow batch command.`);
        }
        const directory = this.temporaryDirectory();
        const file = path.join(directory, `batch-${randomUUID()}.json`);
        fs.writeFileSync(file, JSON.stringify(steps.map(step => ({ command: step.command, input: step.input }))), { mode: 0o600, flag: 'wx' });
        try {
            const args = ['batch', '--steps-file', file, '--on-error', 'stop', '--json'];
            return await this.executeJson(device, args, timeoutMs);
        } finally {
            fs.rmSync(file, { force: true });
        }
    }

    /**
     * `snapshot -i --json` for a device: the interactive tree, parsed. `timeoutMs` is capped by the caller's budget
     * (a failed flow's snapshot counts inside the flow deadline).
     */
    async snapshotInternal(device: QaapDevice, timeoutMs: number = SNAPSHOT_TIMEOUT_MS): Promise<QaapAgentDeviceJsonOutput> {
        return this.executeJson(device, ['snapshot', '-i', '--json'], timeoutMs);
    }

    /** Best-effort `close --session` for the device's session. Failures are ignored. */
    async closeSession(device: QaapDevice): Promise<void> {
        if (!this.isAvailable()) {
            return;
        }
        try {
            await this.execute(device, ['close'], CLOSE_TIMEOUT_MS);
        } catch {
            // The daemon may already be gone; nothing else to clean up for the session.
        }
    }

    /**
     * SIGTERMs the agent-device daemon of this state dir (it also ends its xcodebuild runner children). Only when
     * `daemon.json` names a live process whose command line is agent-device.
     */
    async shutdownDaemon(): Promise<void> {
        const file = path.join(this.stateDirectory(), 'daemon.json');
        let pid: number | undefined;
        try {
            const record = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: unknown };
            pid = typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0 ? record.pid : undefined;
        } catch {
            return;
        }
        if (pid === undefined || !isProcessAlive(pid)) {
            return;
        }
        const commandLine = await this.runner.run('ps', ['-p', String(pid), '-o', 'command='], { timeoutMs: 5_000 });
        if (commandLine.exitCode !== 0 || !/agent-device/.test(String(commandLine.stdout))) {
            return;
        }
        try {
            process.kill(pid, 'SIGTERM');
        } catch {
            // Already exited between the probe and the signal.
        }
    }

    /**
     * Synchronous twin of {@link shutdownDaemon} for the backend's stop, which may not wait for promises: reads
     * `daemon.json`, checks with `ps` that the pid is still agent-device, and SIGTERMs it (ending its runner too).
     */
    shutdownDaemonSync(): void {
        let pid: number | undefined;
        try {
            const record = JSON.parse(fs.readFileSync(path.join(this.stateDirectory(), 'daemon.json'), 'utf8')) as { pid?: unknown };
            pid = typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0 ? record.pid : undefined;
        } catch {
            return;
        }
        if (pid === undefined || !isProcessAlive(pid)) {
            return;
        }
        try {
            const commandLine = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2_000 });
            if (!/agent-device/.test(commandLine)) {
                return;
            }
            process.kill(pid, 'SIGTERM');
        } catch {
            // Gone already, or ps failed: nothing safe to signal.
        }
    }

    /**
     * agent-device keeps `daemon.json` (and `daemon.lock`) when its daemon dies without proving it exited (SIGTERM at
     * Qaaq's stop, a crash, even its own idle exit). Every later call then fails with "Daemon replacement could not
     * be confirmed". The state dir is private to Qaaq, so when the recorded pid is no longer alive nobody owns it:
     * retire the stale record. Never touches a record whose pid is alive.
     */
    recoverStaleDaemon(): boolean {
        const directory = this.stateDirectory();
        const file = path.join(directory, 'daemon.json');
        let pid: number | undefined;
        try {
            const record = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: unknown };
            pid = typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0 ? record.pid : undefined;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return false;
            }
        }
        if (pid !== undefined && isProcessAlive(pid)) {
            return false;
        }
        try {
            fs.rmSync(file, { force: true });
            fs.rmSync(path.join(directory, 'daemon.lock'), { recursive: true, force: true });
            return true;
        } catch {
            return false;
        }
    }

    /** Private directory for the batch step files: inside Qaaq's own state, never the agent's workspace. */
    protected temporaryDirectory(): string {
        const directory = path.join(path.dirname(this.stateDirectory()), 'tmp');
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        return directory;
    }

    /**
     * Runs with `--json` semantics: the output is parsed in full before the display truncation. The args are Qaaq's
     * own (never the agent's paths), so they are not made absolute.
     */
    protected async executeJson(
        device: QaapDevice,
        args: readonly string[],
        timeoutMs: number
    ): Promise<QaapAgentDeviceJsonOutput> {
        const result = await this.execute(device, args, Math.max(MIN_RUN_TIMEOUT_MS, timeoutMs), JSON_MAX_BUFFER_BYTES);
        return {
            exitCode: result.exitCode,
            json: parseJsonOutput(result.stdout),
            stdout: result.stdout.slice(0, QAAP_AGENT_DEVICE_OUTPUT_LIMIT),
            stderr: result.stderr.slice(0, QAAP_AGENT_DEVICE_OUTPUT_LIMIT)
        };
    }

    protected async execute(
        device: QaapDevice,
        args: readonly string[],
        timeoutMs: number,
        maxBuffer?: number
    ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
        const bin = this.requireBin();
        const node = this.nodeCommand();
        if (!this.staleDaemonChecked) {
            this.staleDaemonChecked = true;
            this.recoverStaleDaemon();
        }
        const call = async (): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
            const result = await this.runner.run(node.command, [bin, ...args, ...this.selectors(device)], {
                timeoutMs,
                ...(maxBuffer !== undefined ? { maxBuffer } : {}),
                cwd: this.workspaceDirectory(),
                env: this.minimalEnvironment(node.electron, device.platform === 'android'),
                replaceEnv: true
            });
            return { exitCode: result.exitCode, stdout: String(result.stdout), stderr: String(result.stderr) };
        };
        const first = await call();
        if (first.exitCode !== 0 && /daemon_retirement_unconfirmed|Daemon replacement could not be confirmed/.test(`${first.stdout}\n${first.stderr}`)
            && this.recoverStaleDaemon()) {
            return call();
        }
        return first;
    }

    protected requireBin(): string {
        const bin = this.binPath();
        if (!bin || !fs.existsSync(bin)) {
            throw new QaapDeviceError('unavailable', 'The agent-device CLI is not installed in this Qaaq build.');
        }
        return bin;
    }

    protected nodeCommand(): { command: string; electron: boolean } {
        return { command: process.execPath, electron: Boolean(process.versions.electron) };
    }

    /** The AGENT_DEVICE_* variables Qaaq sets. */
    protected environment(): Record<string, string> {
        return {
            AGENT_DEVICE_HOME: this.stateDirectory(),
            AGENT_DEVICE_STATE_DIR: this.stateDirectory(),
            AGENT_DEVICE_DAEMON_IDLE_TIMEOUT_MS: DAEMON_IDLE_MS,
            AGENT_DEVICE_IOS_RUNNER_IDLE_STOP_MS: DAEMON_IDLE_MS
        };
    }

    /**
     * The only environment agent-device gets: the platform basics and the SDK locations it needs, the AGENT_DEVICE_*
     * variables Qaaq sets, and ELECTRON_RUN_AS_NODE in Electron. Tokens and other secrets are never forwarded.
     * AGENT_DEVICE_HOME keeps agent-device from reading ~/.agent-device/config.json.
     */
    protected minimalEnvironment(electron: boolean, includeAndroidSdk: boolean = false): Record<string, string> {
        const forwarded: Record<string, string> = {};
        for (const name of FORWARDED_ENVIRONMENT_NAMES) {
            const value = process.env[name];
            if (value !== undefined) {
                forwarded[name] = value;
            }
        }
        const sdk = includeAndroidSdk ? this.resolveAndroidSdkRoot(forwarded) : undefined;
        if (sdk) {
            if (!forwarded.ANDROID_HOME) {
                forwarded.ANDROID_HOME = sdk;
            }
            if (!forwarded.ANDROID_SDK_ROOT) {
                forwarded.ANDROID_SDK_ROOT = sdk;
            }
            const extraBins = [path.join(sdk, 'platform-tools'), path.join(sdk, 'emulator')]
                .filter(dir => fs.existsSync(dir));
            if (extraBins.length > 0) {
                const currentParts = (forwarded.PATH ?? '').split(path.delimiter).filter(Boolean);
                const missing = extraBins.filter(dir => !currentParts.includes(dir));
                if (missing.length > 0) {
                    forwarded.PATH = [...currentParts, ...missing].join(path.delimiter);
                }
            }
        }
        return {
            ...forwarded,
            ...(electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
            ...this.environment()
        };
    }

    protected resolveAndroidSdkRoot(env: Readonly<Record<string, string>>): string | undefined {
        const home = env.HOME || os.homedir();
        const defaults = process.platform === 'darwin'
            ? [path.join(home, 'Library', 'Android', 'sdk')]
            : process.platform === 'linux' ? [path.join(home, 'Android', 'Sdk')] : [];
        const candidates = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, ...defaults].filter((value): value is string => Boolean(value));
        return candidates.find(candidate => {
            try {
                return fs.statSync(candidate).isDirectory() && fs.existsSync(path.join(candidate, 'platform-tools', 'adb'));
            } catch {
                return false;
            }
        });
    }

    protected selectors(device: QaapDevice): string[] {
        if (device.platform === 'ios') {
            return ['--platform', 'ios', '--udid', device.id, '--session', this.sessionName(device.id)];
        }
        if (!device.serial) {
            throw new QaapDeviceError('unavailable', `The Android emulator ${device.id} is not running.`);
        }
        return ['--platform', 'android', '--serial', device.serial, '--session', this.sessionName(device.id)];
    }
}

/**
 * The JSON of a `--json` call. The whole stdout is tried first; when it is not JSON (agent-device may print a
 * progress line before the result), the last line that starts with `{` is tried.
 */
function parseJsonOutput(text: string): unknown {
    const trimmed = text.trim();
    try {
        return JSON.parse(trimmed) as unknown;
    } catch {
        // Fall through to the last JSON-looking line.
    }
    const lines = trimmed.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index].trim();
        if (!line.startsWith('{')) {
            continue;
        }
        try {
            return JSON.parse(line) as unknown;
        } catch {
            // Not this line; try the one above.
        }
    }
    return undefined;
}

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}
