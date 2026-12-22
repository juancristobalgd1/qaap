// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { qaapPreviewPortNodeImportFlag } from '@theia/qaap-shared-core/lib/common/qaap-preview-port-preload';
import { rememberAgentProcessIdentity, signalAgentProcessTree } from './qaap-agent-process-signal';
import {
    pruneRestartHistory,
    QaapPreviewLogRing,
    QaapStderrRing,
    shouldAutoRestartPreview,
    type QaapPreviewProcessSnapshot,
    type QaapPreviewProcessIdentity,
    type QaapPreviewProcessStatus,
} from '../common/qaap-preview-supervisor-types';
import { QaapTenantSpawnService } from './qaap-tenant-spawn-service';
import { QAAP_ENV_VARS_UNREADABLE_LOG, QaapEnvVarInjection } from './env-vars/qaap-env-var-injection';
import { QaapPreviewRestoreStore, resolveQaapPreviewRestoreEnabled } from './qaap-preview-restore-store';
import { childProcessEnv } from './qaap-child-process-env';
import { QaapDesktopTaskSandbox } from './qaap-desktop-task-sandbox';
import { stripAnsiEscapes } from '@theia/qaap-shared-core/lib/common/qaap-transcript-content-display';
import { rememberQaapPreviewExit } from '@theia/qaap-shared-core/lib/node/qaap-preview-exit-registry';

/** Longest command line written to the `process exited` log. */
const QAAP_PREVIEW_EXIT_COMMAND_MAX_CHARS = 200;
/** Most output lines (and characters) of the ring written to the `process exited` log. */
const QAAP_PREVIEW_EXIT_OUTPUT_MAX_LINES = 20;
const QAAP_PREVIEW_EXIT_OUTPUT_MAX_CHARS = 2000;

/**
 * Masks secret-looking values before they reach a log: `token=...`, `password: ...`, `api_key=...`, and
 * `Authorization: Bearer ...` (the value only; the key stays readable).
 */
export function redactQaapPreviewLogText(text: string): string {
    return text
        .replace(/\b(authorization)(\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s,;'"&]+/gi, '$1$2<redacted>')
        .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <redacted>')
        .replace(/\b([\w-]*(?:token|secret|password|passwd|api[_-]?key)[\w-]*)(\s*[:=]\s*)[^\s,;'"&]+/gi, '$1$2<redacted>');
}

/** The last output lines of a ring, ANSI-free, redacted and capped at {@link QAAP_PREVIEW_EXIT_OUTPUT_MAX_CHARS}. */
function qaapPreviewLastOutput(lines: readonly string[]): string {
    const text = redactQaapPreviewLogText(stripAnsiEscapes(lines.slice(-QAAP_PREVIEW_EXIT_OUTPUT_MAX_LINES).join('\n')));
    return text.length > QAAP_PREVIEW_EXIT_OUTPUT_MAX_CHARS ? text.slice(-QAAP_PREVIEW_EXIT_OUTPUT_MAX_CHARS) : text;
}

interface QaapPreviewProcessRecord {
    readonly key: string;
    readonly identity?: QaapPreviewProcessIdentity;
    port: number;
    cwd: string;
    status: QaapPreviewProcessStatus;
    child?: ChildProcess;
    startedAt?: number;
    exitedAt?: number;
    exitCode?: number;
    signal?: string;
    everStarted: boolean;
    readonly stderr: QaapStderrRing;
    /** Full stdout + stderr of the current child (see {@link QaapPreviewLogRing}). */
    readonly log: QaapPreviewLogRing;
    /** Argv actually started (before sandbox wrapping), for status reports. */
    plan?: QaapPreviewSupervisorLaunch;
    /** Per-start options; kept so an automatic restart starts the same way. */
    options: QaapPreviewSupervisorStartOptions;
    /** Timestamps (ms) of automatic restarts within the current window. */
    autoRestartAt: number[];
    /** Structured launch supplied by the shared preview plan (non-Node/custom runtimes). */
    launch?: QaapPreviewSupervisorLaunch;
    /** Stop signalled SIGTERM: the record and its port are retired only when the child reports its exit. */
    stopRequested?: boolean;
}

/** True once the child has an exit code or a signal (both stay null/undefined while it runs). */
function isChildExited(child: ChildProcess): boolean {
    return typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
}

export interface QaapPreviewSupervisorLaunch {
    readonly command: string;
    readonly args: readonly string[];
}

export type QaapPreviewPackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';

/** How one start of a supervised dev server behaves. Every field is optional; the defaults are the historical behaviour. */
export interface QaapPreviewSupervisorStartOptions {
    /**
     * `bounded` (default): a crash is restarted at most {@link QAAP_PREVIEW_AUTO_RESTART_MAX} times per window.
     * `never`: a crash is reported, not hidden; the agent preview service uses it until the app has answered once.
     */
    readonly autoRestart?: 'bounded' | 'never';
    /**
     * Start the dev server as the leader of its own process group (POSIX), so a stop reaches the whole tree
     * (`npm` → `node server.js`) and a listening socket can be attributed to it by process group.
     */
    readonly detached?: boolean;
    /** Extra app environment (already validated: no `QAAP_*`, no reserved or secret-looking names). */
    readonly extraEnv?: Readonly<Record<string, string>>;
    /**
     * Set by the restore service when it starts a stored preview again: the restore entry keeps this original save
     * time instead of the restart's, so a restore never renews the 24 h restore window. Defaults to now.
     */
    readonly restoredSavedAt?: number;
}

/**
 * Package-manager shims on Windows are usually `.cmd` files. They cannot be started with
 * child_process.spawn(file, args) directly, so run the known-safe manager/script pair through
 * cmd.exe. POSIX keeps argv execution without a shell.
 */
export function buildQaapPreviewScriptCommand(
    packageManager: QaapPreviewPackageManager,
    /** A validated `package.json` script name (letters, digits, `:_.-`), so it is safe inside the cmd.exe string. */
    script: string,
    platform: string = process.platform,
): { readonly command: string; readonly args: string[] } {
    if (platform === 'win32') {
        return {
            command: process.env.ComSpec || 'cmd.exe',
            args: ['/d', '/s', '/c', `${packageManager} run ${script}`],
        };
    }
    return { command: packageManager, args: ['run', script] };
}

/**
 * The package-script argv that runs `dev` (or `start` when there is no `dev`) in `cwd`, or undefined
 * when the directory has no usable package.json script. `detect` picks the package manager.
 */
export function resolveQaapPreviewDevScriptCommand(
    cwd: string,
    detect: (dir: string) => QaapPreviewPackageManager = detectQaapPreviewPackageManager,
): { command: string; args: string[] } | undefined {
    let script: 'dev' | 'start' = 'dev';
    try {
        const manifest = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
        const scripts = manifest.scripts ?? {};
        if (!scripts.dev && scripts.start) {
            script = 'start';
        } else if (!scripts.dev && !scripts.start) {
            return undefined;
        }
    } catch {
        return undefined;
    }
    return buildQaapPreviewScriptCommand(detect(cwd), script);
}

/** Package manager of the project in `cwd`, from its lockfile (npm when none). */
export function detectQaapPreviewPackageManager(cwd: string): QaapPreviewPackageManager {
    if (fs.existsSync(path.join(cwd, 'pnpm-lock.yaml'))) {
        return 'pnpm';
    }
    if (fs.existsSync(path.join(cwd, 'yarn.lock'))) {
        return 'yarn';
    }
    if (fs.existsSync(path.join(cwd, 'bun.lockb')) || fs.existsSync(path.join(cwd, 'bun.lock'))) {
        return 'bun';
    }
    return 'npm';
}

/**
 * A preview dev server is user app code: it must not inherit the Qaap host runtime. Every `QAAP_*`
 * key of the base env is dropped (case-insensitively, as Windows env names are). No `QAAP_*` key is
 * kept: Qaap sets `QAAP_PREVIEW_PORT` itself, and the port preload (`qaapPreviewPortNodeImportFlag`)
 * reads only that one. Inherited ones would point a nested Qaap at the host's stores, cloud mode,
 * preview base domain and task tokens.
 */
export function qaapPreviewProcessBaseEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(base)) {
        if (!/^QAAP_/i.test(key)) {
            env[key] = value;
        }
    }
    return env;
}

/**
 * Dev-server env pinned to `port` the way the frontend bootstrap pins it: `PORT` for generic
 * servers plus `QAAP_PREVIEW_PORT` and the framework preload, so Vite/Astro/Next/Remix (which
 * ignore `PORT`) bind exactly this port with `--strictPort` instead of their default one.
 * Inherited `QAAP_*` variables are stripped first (see {@link qaapPreviewProcessBaseEnv}).
 */
export function buildQaapPreviewProcessEnv(base: NodeJS.ProcessEnv, port: number): NodeJS.ProcessEnv {
    return {
        ...qaapPreviewProcessBaseEnv(base),
        PORT: String(port),
        QAAP_PREVIEW_PORT: String(port),
        // Same rule as the terminal path (`wrapCommandForDevNodeEnv`): a dev server must not inherit
        // the host's NODE_ENV=production (dev branches off, and a nested Qaap refuses skip-auth).
        NODE_ENV: 'development',
        NODE_OPTIONS: [base.NODE_OPTIONS, qaapPreviewPortNodeImportFlag(true)].filter(Boolean).join(' '),
        BROWSER: 'none',
    };
}

/**
 * Supervises dev-server child processes started via the preview restart endpoint. The primary
 * dev server is normally spawned by the frontend bootstrap terminal (which the backend cannot
 * reach); this supervisor owns only the children it (re)starts, so it can reliably detect their
 * death — recording exit code, signal, and a rolling stderr tail — and drive a friendly failure
 * page plus bounded auto-restart. Children are killed when the backend process exits to avoid
 * orphaned dev servers.
 */
@injectable()
export class QaapPreviewSupervisor implements BackendApplicationContribution {

    @inject(QaapTenantSpawnService)
    protected readonly tenantSpawn: QaapTenantSpawnService;

    /**
     * Persists the launch plan of every child spawned under an identity, so the restore service can start it
     * again after a desktop restart. Optional: without it the supervisor behaves exactly as before.
     */
    @optional()
    @inject(QaapPreviewRestoreStore)
    protected readonly restoreStore?: QaapPreviewRestoreStore;

    /** The owner's Settings → Environment variables, injected into the dev server's environment. Optional: tests. */
    @optional()
    @inject(QaapEnvVarInjection)
    protected readonly userEnvVars?: QaapEnvVarInjection;

    protected readonly records = new Map<string, QaapPreviewProcessRecord>();
    /** macOS desktop write sandbox for isolated task worktrees (a seam for tests). */
    protected desktopSandbox: Pick<QaapDesktopTaskSandbox, 'appliesTo' | 'wrapArgv'> = QaapDesktopTaskSandbox.shared;
    /** Starts still spawning, per preview key: a concurrent start reuses the promise instead of a second dev server. */
    protected readonly pendingStarts = new Map<string, Promise<QaapPreviewProcessStatus>>();
    protected cleanupRegistered = false;
    /** How long a stopping child may take to exit after SIGTERM before a restart escalates to SIGKILL. */
    protected readonly retireTimeoutMs: number = 5000;
    /** How long a SIGKILLed child may take to report its exit before the restart is refused. */
    protected readonly killTimeoutMs: number = 2000;

    /**
     * Starts (or restarts) a dev server for `cwd` on `port`. If a supervised child is already
     * live on that port it is returned as-is. A child that was stopped but has not exited yet is
     * waited for (then SIGKILLed if it ignores SIGTERM) before the fresh server is spawned, so two
     * servers never race for the same port. Returns the resulting status.
     */
    async start(
        cwd: string,
        port: number,
        identity?: QaapPreviewProcessIdentity,
        launch?: QaapPreviewSupervisorLaunch,
        options: QaapPreviewSupervisorStartOptions = {},
    ): Promise<QaapPreviewProcessStatus> {
        const key = identity?.previewId ?? `legacy-port-${port}`;
        const pending = this.pendingStarts.get(key);
        if (pending) {
            return pending;
        }
        const existing = this.records.get(key);
        if (existing && existing.status !== 'exited' && existing.child && existing.child.exitCode === null && !existing.stopRequested) {
            return existing.status;
        }
        const collision = [...this.records.values()].find(record => record.key !== key
            && record.port === port && record.status !== 'exited' && record.child?.exitCode === null);
        if (collision) {
            throw new Error(`Preview port ${port} is already reserved by ${collision.identity?.previewId ?? collision.key}.`);
        }
        // A record stopped on purpose but still alive is retired first; only then is a fresh child spawned.
        const retiring = existing?.stopRequested && existing.child ? existing : undefined;
        const starting = this.spawnAfterRetired(key, retiring, cwd, port, existing?.autoRestartAt ?? [], identity, launch, options)
            .finally(() => this.pendingStarts.delete(key));
        this.pendingStarts.set(key, starting);
        return starting;
    }

    /**
     * Spawns the dev server for `key` once the stopped record `retiring` (if any) has really exited. A child
     * that ignores SIGTERM is SIGKILLed after {@link retireTimeoutMs}; if it still does not exit, the start is
     * refused, so the new server never races the old one for its port.
     */
    protected async spawnAfterRetired(
        key: string,
        retiring: QaapPreviewProcessRecord | undefined,
        cwd: string,
        port: number,
        autoRestartAt: number[],
        identity?: QaapPreviewProcessIdentity,
        launch?: QaapPreviewSupervisorLaunch,
        options: QaapPreviewSupervisorStartOptions = {},
    ): Promise<QaapPreviewProcessStatus> {
        if (retiring?.child) {
            const child = retiring.child;
            if (!await this.waitForChildExit(child, this.retireTimeoutMs)) {
                signalAgentProcessTree(child, 'SIGKILL');
                if (!await this.waitForChildExit(child, this.killTimeoutMs)) {
                    throw new Error(`Preview ${key} is still shutting down.`);
                }
            }
            if (this.records.get(key) === retiring) {
                this.records.delete(key);
            }
        }
        return this.spawnDevServer(cwd, port, autoRestartAt, identity, launch, options);
    }

    /**
     * Resolves true once `child` has exited, or false when it is still alive after `timeoutMs`.
     * A child that has already exited resolves true at once.
     */
    protected waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
        if (isChildExited(child)) {
            return Promise.resolve(true);
        }
        return new Promise<boolean>(resolve => {
            const onExit = (): void => {
                clearTimeout(timer);
                resolve(true);
            };
            const timer = setTimeout(() => {
                child.off('exit', onExit);
                resolve(isChildExited(child));
            }, timeoutMs);
            child.once('exit', onExit);
        });
    }

    /**
     * Terminates a supervised child and retires its record. Used by short-lived consumers
     * (headless capture) so their servers never outlive the job that needed them.
     */
    stop(previewId: string): boolean {
        const record = this.records.get(previewId);
        if (!record) {
            // Explicit stop of a preview this process no longer holds (e.g. before a restore ran): it must not come back.
            this.restoreStore?.remove(previewId);
            return false;
        }
        if (record.child && record.child.exitCode === null) {
            const outcome = signalAgentProcessTree(record.child, 'SIGTERM');
            if (outcome === 'failed') {
                // The dev server may still be running: keep its record (and port) so it is not reported as stopped.
                console.warn(`[qaap-preview] could not stop preview ${previewId}; its dev server may still be running`);
                return false;
            }
            this.restoreStore?.remove(previewId);
            if (outcome === 'sent') {
                // Not confirmed dead yet: the record and its port stay until the child exits (see recordExit).
                record.stopRequested = true;
                return true;
            }
        } else {
            this.restoreStore?.remove(previewId);
        }
        // Already gone (ESRCH or never spawned): nothing can still hold the port.
        this.records.delete(previewId);
        return false;
    }

    /** The identity a preview dev server in `cwd` runs as, or undefined when it is not dropped (or cannot be resolved). */
    protected previewIdentityFor(cwd: string): { uid?: number; gid?: number } | undefined {
        try {
            return this.tenantSpawn.resolveSpawnIdentity(cwd);
        } catch {
            return undefined;
        }
    }

    /** Returns a serializable snapshot for the failure page, if this port was ever supervised. */
    describe(previewIdOrPort: string | number): QaapPreviewProcessSnapshot | undefined {
        const key = typeof previewIdOrPort === 'number' ? `legacy-port-${previewIdOrPort}` : previewIdOrPort;
        const record = this.records.get(key)
            ?? (typeof previewIdOrPort === 'number'
                ? [...this.records.values()].find(candidate => candidate.port === previewIdOrPort)
                : undefined);
        if (!record) {
            return undefined;
        }
        return {
            previewId: record.identity?.previewId,
            port: record.port,
            cwd: record.cwd,
            status: record.status,
            startedAt: record.startedAt ? new Date(record.startedAt).toISOString() : undefined,
            exitedAt: record.exitedAt ? new Date(record.exitedAt).toISOString() : undefined,
            exitCode: record.exitCode,
            signal: record.signal,
            stderrTail: record.stderr.snapshot(),
            autoRestartAt: [...record.autoRestartAt],
            processId: record.child?.pid,
            ...(record.stopRequested ? { stopRequested: true } : {}),
            ...(record.plan ? { launch: { command: record.plan.command, args: [...record.plan.args] } } : {}),
        };
    }

    /** Full output of a supervised preview (current or last child), or undefined when it was never supervised. */
    logOf(previewId: string): QaapPreviewLogRing | undefined {
        return this.records.get(previewId)?.log;
    }

    /**
     * Changes the restart policy of a live record: the agent preview service switches a preview to `bounded`
     * once the app has answered, so a later crash while the user browses recovers once.
     */
    setAutoRestart(previewId: string, mode: 'bounded' | 'never'): void {
        const record = this.records.get(previewId);
        if (record) {
            record.options = { ...record.options, autoRestart: mode };
        }
    }

    protected async spawnDevServer(
        cwd: string,
        port: number,
        autoRestartAt: number[],
        identity?: QaapPreviewProcessIdentity,
        launch?: QaapPreviewSupervisorLaunch,
        options: QaapPreviewSupervisorStartOptions = {},
    ): Promise<QaapPreviewProcessStatus> {
        const key = identity?.previewId ?? `legacy-port-${port}`;
        const plan = launch ?? this.resolveDevCommand(cwd);
        if (!plan) {
            const failed: QaapPreviewProcessRecord = {
                key,
                identity,
                port,
                cwd,
                status: 'exited',
                everStarted: false,
                exitCode: 1,
                exitedAt: Date.now(),
                stderr: new QaapStderrRing(),
                log: new QaapPreviewLogRing(),
                options,
                autoRestartAt,
                launch,
            };
            failed.stderr.push('No runnable preview launch plan was found for this workspace.\n');
            failed.log.push('qaap', 'No runnable preview launch plan was found for this workspace.\n');
            this.records.set(key, failed);
            return 'exited';
        }
        this.registerCleanup();
        // SEC-1: the dev server runs workspace-controlled code (package script or validated argv plan),
        // so it MUST drop to the tenant uid — otherwise a malicious repo's `dev` script runs as root and
        // defeats uid-per-user isolation. spawnArgvPrepared enforces the fail-closed policy, provisions
        // + chowns the tenant tree, and wraps the command in `setpriv --clear-groups`. resolveProcessEnv
        // points HOME/USER at the tenant's writable home. No-op when uid-per-user is off / not root.
        let child: ChildProcess;
        try {
            // Settings → Environment variables of the preview's owner (`all` + this project's). They sit in the base
            // env, so the port, NODE_ENV, NODE_OPTIONS and BROWSER this supervisor pins below still win.
            const baseEnv = childProcessEnv();
            if (this.userEnvVars) {
                // A waiting keychain starts the preview without the variables (the same line as an unreadable value).
                await this.userEnvVars.applyTo(baseEnv, identity?.ownerLogin, cwd).catch(() => {
                    console.warn(QAAP_ENV_VARS_UNREADABLE_LOG);
                });
            }
            const env = this.tenantSpawn.resolveProcessEnv(cwd, {
                ...buildQaapPreviewProcessEnv(baseEnv, port),
                ...(options.extraEnv ?? {}),
            });
            // macOS desktop, isolated task worktree: the dev server runs repo code the agent may have just written,
            // so it gets the same Seatbelt write sandbox as the agent (fails closed when sandbox-exec is unusable).
            const spawnPlan = this.desktopSandbox.appliesTo(cwd)
                ? await this.desktopSandbox.wrapArgv(plan.command, plan.args, cwd, env)
                : plan;
            const detached = options.detached === true && process.platform !== 'win32';
            child = await this.tenantSpawn.spawnArgvPreparedAsync(spawnPlan.command, spawnPlan.args, { cwd, env, ...(detached ? { detached: true } : {}) });
            rememberAgentProcessIdentity(child, this.previewIdentityFor(cwd));
        } catch (error) {
            const refused: QaapPreviewProcessRecord = {
                key,
                identity,
                port,
                cwd,
                status: 'exited',
                everStarted: false,
                exitCode: 1,
                exitedAt: Date.now(),
                stderr: new QaapStderrRing(),
                log: new QaapPreviewLogRing(),
                options,
                autoRestartAt,
                plan,
            };
            refused.stderr.push(`Refusing to start the dev server: ${error instanceof Error ? error.message : String(error)}\n`);
            refused.log.push('qaap', `Refusing to start the dev server: ${error instanceof Error ? error.message : String(error)}\n`);
            this.records.set(key, refused);
            return 'exited';
        }
        const record: QaapPreviewProcessRecord = {
            key,
            identity,
            port,
            cwd,
            status: 'starting',
            child,
            startedAt: Date.now(),
            everStarted: true,
            stderr: new QaapStderrRing(),
            log: new QaapPreviewLogRing(),
            options,
            autoRestartAt,
            launch,
            plan,
        };
        this.records.set(key, record);
        this.rememberLaunch(key, identity, cwd, port, plan, options);

        child.stderr?.on('data', (chunk: Buffer) => {
            const text = chunk.toString();
            record.stderr.push(text);
            record.log.push('stderr', text);
        });
        child.stdout?.on('data', (chunk: Buffer) => {
            const text = chunk.toString();
            record.log.push('stdout', text);
            if (record.status === 'starting') {
                record.status = 'running';
            }
            // Keep fatal stdout diagnostics (many dev servers print crashes to stdout).
            if (/error|fatal|exception|cannot find|failed/i.test(text)) {
                record.stderr.push(text);
            }
        });
        child.on('error', err => {
            record.stderr.push(`spawn error: ${err.message}\n`);
            this.recordExit(record, 1, undefined);
        });
        child.on('exit', (code, signal) => {
            this.recordExit(record, code ?? undefined, signal ?? undefined);
        });
        child.on('close', (code, signal) => {
            this.recordExit(record, code ?? undefined, signal ?? undefined);
        });
        return 'starting';
    }

    protected recordExit(record: QaapPreviewProcessRecord, exitCode: number | undefined, signal: string | undefined): void {
        if (record.status === 'exited') {
            return;
        }
        const pid = record.child?.pid;
        record.status = 'exited';
        record.exitedAt = Date.now();
        record.exitCode = exitCode;
        record.signal = signal;
        record.child = undefined;
        record.log.flush();
        this.logExit(record, pid, exitCode, signal);
        record.log.push('qaap', `[qaap] the dev server exited (${signal ? `signal ${signal}` : `code ${exitCode ?? '?'}`}).\n`);
        if (record.stopRequested) {
            // Stopped on purpose and confirmed gone: retire the record, which also frees its port. No auto-restart.
            if (this.records.get(record.key) === record) {
                this.records.delete(record.key);
            }
            return;
        }
        this.maybeAutoRestart(record);
    }

    /**
     * Logs why the dev server stopped, once, when it exits: command, pid, exit code or signal, uptime and the last
     * output lines. The exit is also published for the port reaper's `reaped stopped process` log.
     */
    protected logExit(record: QaapPreviewProcessRecord, pid: number | undefined, exitCode: number | undefined, signal: string | undefined): void {
        const plan = record.plan ?? record.launch;
        const commandLine = plan ? redactQaapPreviewLogText([plan.command, ...plan.args].join(' ')) : undefined;
        const lastOutput = qaapPreviewLastOutput(record.log.tail(QAAP_PREVIEW_EXIT_OUTPUT_MAX_LINES, { stream: 'all' }).map(line => line.text));
        const previewId = record.identity?.previewId;
        if (previewId) {
            rememberQaapPreviewExit(previewId, { exitCode, signal });
        }
        console.warn('[qaap-preview] process exited', {
            previewId,
            ownerLogin: record.identity?.ownerLogin,
            command: commandLine?.slice(0, QAAP_PREVIEW_EXIT_COMMAND_MAX_CHARS),
            pid,
            exitCode,
            signal,
            uptimeMs: record.startedAt ? Date.now() - record.startedAt : undefined,
            lastOutput,
            ...(signal === 'SIGKILL' && !lastOutput ? { hint: 'killed (SIGKILL): likely out of memory or killed by the supervisor' } : {}),
        });
    }

    protected maybeAutoRestart(record: QaapPreviewProcessRecord): void {
        // Stopped on purpose (even when it died from the stop signal): never resurrect it.
        if (record.stopRequested) {
            return;
        }
        // Clean exit (code 0, no signal): the user stopped it — do not resurrect.
        if (record.exitCode === 0 && !record.signal) {
            return;
        }
        if (record.options.autoRestart === 'never') {
            return;
        }
        const now = Date.now();
        const history = pruneRestartHistory(record.autoRestartAt, now);
        if (!shouldAutoRestartPreview(history, now)) {
            record.autoRestartAt = history;
            return;
        }
        record.autoRestartAt = [...history, now];
        // Small delay so a crash-on-boot app cannot busy-loop between spawns.
        setTimeout(() => {
            if (this.records.get(record.key) === record && record.status === 'exited' && !record.stopRequested) {
                void this.spawnDevServer(record.cwd, record.port, record.autoRestartAt, record.identity, record.launch, record.options);
            }
        }, 1500).unref?.();
    }

    protected resolveDevCommand(cwd: string): { command: string; args: string[] } | undefined {
        return resolveQaapPreviewDevScriptCommand(cwd, dir => this.detectPackageManager(dir));
    }

    /**
     * Whether launch plans are persisted for a restart (see {@link resolveQaapPreviewRestoreEnabled}). Protected so
     * tests can decide it without the process environment.
     */
    protected isRestoreEnabled(): boolean {
        return resolveQaapPreviewRestoreEnabled();
    }

    /**
     * Writes the restore entry for a child that just spawned under a preview identity. Only the plan that the
     * supervisor was asked to run is stored (not the desktop-sandbox wrapper), so a restore re-applies the wrapper.
     * Nothing is written when restore is off. A child started with extra env is never stored (the env may carry
     * secrets), and any older entry for its preview is dropped.
     */
    protected rememberLaunch(
        key: string,
        identity: QaapPreviewProcessIdentity | undefined,
        cwd: string,
        port: number,
        plan: QaapPreviewSupervisorLaunch | undefined,
        options: QaapPreviewSupervisorStartOptions,
    ): void {
        if (!this.restoreStore || !identity?.previewId || !identity.ownerLogin || !plan || !this.isRestoreEnabled()) {
            return;
        }
        try {
            if (options.extraEnv && Object.keys(options.extraEnv).length > 0) {
                this.restoreStore.remove(identity.previewId);
                return;
            }
            this.restoreStore.save({
                previewId: identity.previewId,
                ownerLogin: identity.ownerLogin,
                root: cwd,
                port,
                cwd,
                command: plan.command,
                args: plan.args.map(arg => arg.replaceAll('{{PORT}}', String(port))),
                savedAt: options.restoredSavedAt ?? Date.now(),
            });
        } catch (error) {
            console.warn(`[qaap-preview] could not record the restore plan for ${key}:`, error);
        }
    }

    protected detectPackageManager(cwd: string): QaapPreviewPackageManager {
        return detectQaapPreviewPackageManager(cwd);
    }

    /**
     * Kills supervised dev servers as part of Theia's ordered shutdown. Theia's own
     * SIGINT/SIGTERM handler awaits every contribution's `onStop` (runner, stores, auto-resume
     * state) before exiting, so this must never call `process.exit()` itself.
     */
    onStop(): void {
        this.killAll();
    }

    protected killAll(): void {
        for (const record of this.records.values()) {
            if (record.child && record.child.exitCode === null
                && signalAgentProcessTree(record.child, 'SIGTERM') === 'failed') {
                console.warn(`[qaap-preview] could not stop preview on port ${record.port}; its dev server may still be running`);
            }
        }
    }

    protected registerCleanup(): void {
        if (this.cleanupRegistered) {
            return;
        }
        this.cleanupRegistered = true;
        // Safety net for exits that bypass graceful shutdown; signals go through `onStop`.
        process.once('exit', () => this.killAll());
    }
}
