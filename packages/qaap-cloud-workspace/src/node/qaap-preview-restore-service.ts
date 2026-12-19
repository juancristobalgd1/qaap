// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import * as fs from 'fs';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import * as net from 'net';
import { isQaapProcessPreviewIdentity } from '@theia/qaap-shared-core/lib/common/qaap-preview-identity';
import { materializeQaapPreviewLaunchPlan, QAAP_PREVIEW_PORT_PLACEHOLDER } from '@theia/qaap-shared-core/lib/common/qaap-preview-launch-plan';
import { QaapDevPreviewPortRegistry, type QaapDevPreviewRecord } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-port-registry';
import { probeQaapPreviewPidLiveness, type QaapPreviewPidLiveness } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-process-liveness';
import { resolveHeadlessCaptureAppTarget, type QaapHeadlessCaptureAppTarget } from './qaap-headless-visual-capture';
import { QaapPreviewRestoreStore, type QaapPreviewRestoreEntry } from './qaap-preview-restore-store';
import { QaapPreviewSupervisor, resolveQaapPreviewDevScriptCommand } from './qaap-preview-supervisor';

const LOG_PREFIX = '[qaap-preview-restore]';
/** Only previews touched this recently are brought back. */
export const QAAP_PREVIEW_RESTORE_WINDOW_MS = 24 * 60 * 60_000;
/** Most previews restored at one start. */
export const QAAP_PREVIEW_RESTORE_MAX_PREVIEWS = 4;
const PORT_PROBE_TIMEOUT_MS = 500;

/**
 * Restore is on for the desktop app (the backend runs inside Electron) and off on hosted servers. `QAAP_PREVIEW_RESTORE=1`
 * forces it on, `QAAP_PREVIEW_RESTORE=0` forces it off.
 */
export function resolveQaapPreviewRestoreEnabled(
    env: NodeJS.ProcessEnv = process.env,
    electron: boolean = isElectronBackend(),
): boolean {
    const flag = env.QAAP_PREVIEW_RESTORE?.trim();
    if (flag === '0') {
        return false;
    }
    if (flag === '1') {
        return true;
    }
    return electron;
}

/** True when this backend is the desktop app's: `QAAP_DESKTOP` (set by the packaged app) or Electron running it. */
export function isElectronBackend(): boolean {
    return isQaapDesktopRuntime() || 'electron' in process.versions || process.env.ELECTRON_RUN_AS_NODE === '1';
}

/**
 * The port of the IDE listener. Mirrors `getQaapBackendListenPort` in `qaap-dev-preview-endpoint.ts` (not exported there):
 * the `PORT` env var, or 3000.
 */
export function resolveQaapPreviewRestoreIdePort(env: NodeJS.ProcessEnv = process.env): number {
    const parsed = Number(env.PORT);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 3000;
}

export interface QaapPreviewRestoreCandidateOptions {
    /** Port of the IDE listener; a preview never restores onto it. */
    readonly idePort: number;
    readonly now: number;
    /** Liveness of a record's pid. Only `alive` excludes a record. */
    readonly livenessOf: (record: QaapDevPreviewRecord) => QaapPreviewPidLiveness;
    readonly windowMs?: number;
    readonly maxCandidates?: number;
}

/**
 * Registry records that may be brought back: process-scoped identities (not adopted external listeners),
 * not on the IDE port, touched within the window, whose process is not alive. Newest first, at most
 * `maxCandidates`. Port occupancy is checked separately by the service (it needs a socket probe).
 */
export function selectQaapPreviewRestoreCandidates(
    records: readonly QaapDevPreviewRecord[],
    options: QaapPreviewRestoreCandidateOptions,
): QaapDevPreviewRecord[] {
    const windowMs = options.windowMs ?? QAAP_PREVIEW_RESTORE_WINDOW_MS;
    const maxCandidates = options.maxCandidates ?? QAAP_PREVIEW_RESTORE_MAX_PREVIEWS;
    return records
        .filter(record => isQaapProcessPreviewIdentity(record)
            && !record.adopted
            && record.port !== options.idePort
            && options.now - record.touchedAt <= windowMs
            && options.livenessOf(record) !== 'alive')
        .sort((left, right) => right.touchedAt - left.touchedAt)
        .slice(0, maxCandidates);
}

/** How a restore target is looked up when no launch plan was stored: the headless capture's app detection. */
export type QaapPreviewRestoreDetector = (root: string) => QaapHeadlessCaptureAppTarget | undefined;

export type QaapPreviewRestoreLaunch =
    | { readonly ok: true; readonly cwd: string; readonly command: string; readonly args: readonly string[]; readonly extraEnv?: Readonly<Record<string, string>> }
    | { readonly ok: false; readonly reason: string };

/**
 * The argv a candidate restarts with. A stored plan wins (it is exactly what ran); otherwise the root is detected:
 * a target with an explicit `launch` plan is materialized on the record's port, a package script runs `dev`/`start`.
 * Static sites and roots that cannot be resolved are skipped (`ok: false`). Directories must exist.
 */
export function resolveQaapPreviewRestoreLaunch(
    record: Pick<QaapDevPreviewRecord, 'previewId' | 'ownerLogin' | 'root' | 'port'>,
    stored: QaapPreviewRestoreEntry | undefined,
    detect: QaapPreviewRestoreDetector = root => resolveHeadlessCaptureAppTarget(root),
    isDirectory: (dir: string) => boolean = defaultIsDirectory,
    scriptCommand: (dir: string) => { command: string; args: string[] } | undefined = dir => resolveQaapPreviewDevScriptCommand(dir),
): QaapPreviewRestoreLaunch {
    if (stored) {
        // previewId + owner identify the run; `root` is not compared: the registry keeps the canonical (realpath)
        // root while the supervisor stored the cwd it was given, which differ under symlinks (macOS /var → /private/var).
        if (stored.previewId !== record.previewId || stored.ownerLogin !== record.ownerLogin) {
            return { ok: false, reason: 'the stored launch plan belongs to another preview' };
        }
        if (!isDirectory(stored.cwd)) {
            return { ok: false, reason: 'the stored working directory no longer exists' };
        }
        const argv = materializeArgv({ command: stored.command, args: [...stored.args] }, record.port);
        return { ok: true, cwd: stored.cwd, command: argv.command, args: [...argv.args], ...(stored.extraEnv ? { extraEnv: stored.extraEnv } : {}) };
    }
    const target = detect(record.root);
    if (!target || target.kind === 'static') {
        return { ok: false, reason: 'no runnable dev server was detected for this root' };
    }
    if (!isDirectory(target.root)) {
        return { ok: false, reason: 'the detected directory does not exist' };
    }
    if (target.launch) {
        const argv = materializeQaapPreviewLaunchPlan(target.launch, record.port);
        return { ok: true, cwd: target.root, command: argv.command, args: [...argv.args] };
    }
    const script = scriptCommand(target.root);
    if (!script) {
        return { ok: false, reason: 'the package has no dev or start script' };
    }
    return { ok: true, cwd: target.root, command: script.command, args: script.args };
}

function materializeArgv(argv: { command: string; args: string[] }, port: number): { command: string; args: string[] } {
    const replace = (value: string): string => value.replaceAll(QAAP_PREVIEW_PORT_PLACEHOLDER, String(port));
    return { command: replace(argv.command), args: argv.args.map(replace) };
}

function defaultIsDirectory(dir: string): boolean {
    try {
        return fs.statSync(dir).isDirectory();
    } catch {
        return false;
    }
}

/**
 * Brings back the dev-server previews that were live before the desktop app quit, on the same port and under
 * the same preview identity (the registry record is kept, so its access token and URL do not change). Runs once
 * per backend start, a moment after startup, and only when restore is enabled (see
 * {@link resolveQaapPreviewRestoreEnabled}). Each restored child is attached to its registry record right away,
 * so the port reaper, which runs about a minute after startup, sees a live pid and keeps the record.
 */
@injectable()
export class QaapPreviewRestoreService implements BackendApplicationContribution {

    @inject(QaapDevPreviewPortRegistry)
    protected readonly registry: QaapDevPreviewPortRegistry;

    @inject(QaapPreviewSupervisor)
    protected readonly supervisor: QaapPreviewSupervisor;

    @inject(QaapPreviewRestoreStore)
    protected readonly store: QaapPreviewRestoreStore;

    onStart(): void {
        if (!resolveQaapPreviewRestoreEnabled()) {
            return;
        }
        // Not awaited: the backend must not wait for dev servers to boot.
        setTimeout(() => {
            this.restoreAll().catch(error => console.warn(`${LOG_PREFIX} restore failed:`, error));
        }, 0);
    }

    /** One pass over the registry records. Exposed for tests. */
    async restoreAll(now: number = Date.now()): Promise<void> {
        const records = this.registry.records();
        const live = new Set(records.map(record => record.previewId));
        const cutoff = now - QAAP_PREVIEW_RESTORE_WINDOW_MS;
        this.store.prune(entry => live.has(entry.previewId) && entry.savedAt >= cutoff);
        const stored = new Map(this.store.load().map(entry => [entry.previewId, entry] as const));
        const candidates = selectQaapPreviewRestoreCandidates(records, {
            idePort: resolveQaapPreviewRestoreIdePort(),
            now,
            livenessOf: record => this.livenessOf(record),
        });
        for (const record of candidates) {
            try {
                await this.restoreOne(record, stored.get(record.previewId));
            } catch (error) {
                console.warn(`${LOG_PREFIX} could not restore preview ${record.previewId}:`, error);
            }
        }
    }

    protected livenessOf(record: QaapDevPreviewRecord): QaapPreviewPidLiveness {
        if (record.osProcessId === undefined) {
            return 'unknown';
        }
        return probeQaapPreviewPidLiveness(record.osProcessId, undefined, { fingerprint: record.osProcessFingerprint });
    }

    protected async restoreOne(record: QaapDevPreviewRecord, stored: QaapPreviewRestoreEntry | undefined): Promise<void> {
        if (!isQaapProcessPreviewIdentity(record)) {
            return;
        }
        if (!await this.isPortFree(record.port)) {
            console.warn(`${LOG_PREFIX} skipped preview ${record.previewId}: port ${record.port} is in use`);
            return;
        }
        const launch = resolveQaapPreviewRestoreLaunch(record, stored, root => resolveHeadlessCaptureAppTarget(root));
        if (!launch.ok) {
            console.info(`${LOG_PREFIX} skipped preview ${record.previewId}: ${launch.reason}`);
            return;
        }
        const identity = {
            previewId: record.previewId,
            projectId: record.projectId,
            conversationId: record.conversationId,
            userId: record.userId,
            workspaceId: record.workspaceId,
            processId: record.processId,
            ownerLogin: record.ownerLogin,
        };
        const status = await this.supervisor.start(
            launch.cwd,
            record.port,
            identity,
            { command: launch.command, args: [...launch.args] },
            { autoRestart: 'never', detached: true, ...(launch.extraEnv ? { extraEnv: launch.extraEnv } : {}) },
        );
        if (status === 'exited') {
            console.warn(`${LOG_PREFIX} preview ${record.previewId} did not start`);
            return;
        }
        const pid = this.supervisor.describe(record.previewId)?.processId;
        if (pid !== undefined) {
            this.registry.attachProcess(record.previewId, record.ownerLogin, pid);
        }
        this.registry.touchPreview(record.previewId, record.ownerLogin);
        console.info(`${LOG_PREFIX} restored preview`, { previewId: record.previewId, root: record.root, port: record.port });
    }

    /** True when nothing answers on the port and it can be bound on loopback. */
    protected async isPortFree(port: number): Promise<boolean> {
        if (await this.probeAccepts(port)) {
            return false;
        }
        return this.canBind(port);
    }

    protected probeAccepts(port: number): Promise<boolean> {
        return new Promise(resolve => {
            const socket = net.connect({ port, host: '127.0.0.1' });
            const finish = (accepted: boolean): void => {
                socket.removeAllListeners();
                socket.destroy();
                resolve(accepted);
            };
            socket.setTimeout(PORT_PROBE_TIMEOUT_MS, () => finish(false));
            socket.once('connect', () => finish(true));
            socket.once('error', () => finish(false));
        });
    }

    protected canBind(port: number): Promise<boolean> {
        return new Promise(resolve => {
            const server = net.createServer();
            server.once('error', () => resolve(false));
            server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
        });
    }
}
