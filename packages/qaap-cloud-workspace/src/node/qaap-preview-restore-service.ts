// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import * as fs from 'fs';
import * as net from 'net';
import { isQaapProcessPreviewIdentity } from '@theia/qaap-shared-core/lib/common/qaap-preview-identity';
import { materializeQaapPreviewLaunchPlan, QAAP_PREVIEW_PORT_PLACEHOLDER } from '@theia/qaap-shared-core/lib/common/qaap-preview-launch-plan';
import { QaapDevPreviewPortRegistry, type QaapDevPreviewRecord } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-port-registry';
import { probeQaapPreviewPidLiveness, type QaapPreviewPidLiveness } from '@theia/qaap-shared-core/lib/node/qaap-dev-preview-process-liveness';
import { resolveHeadlessCaptureAppTarget, type QaapHeadlessCaptureAppTarget } from './qaap-headless-visual-capture';
import { QaapPreviewRestoreStore, resolveQaapPreviewRestoreEnabled, type QaapPreviewRestoreEntry } from './qaap-preview-restore-store';
import { QaapPreviewSupervisor, resolveQaapPreviewDevScriptCommand } from './qaap-preview-supervisor';

export { isElectronBackend, resolveQaapPreviewRestoreEnabled } from './qaap-preview-restore-store';

const LOG_PREFIX = '[qaap-preview-restore]';
/** Only previews touched this recently are brought back. */
export const QAAP_PREVIEW_RESTORE_WINDOW_MS = 24 * 60 * 60_000;
/** Most previews restored at one start. */
export const QAAP_PREVIEW_RESTORE_MAX_PREVIEWS = 4;
/** A restored dev server that has not answered on its port by then is stopped: its guessed command bound elsewhere. */
export const QAAP_PREVIEW_RESTORE_PORT_CHECK_MS = 90_000;
const PORT_PROBE_TIMEOUT_MS = 500;
/** Record process-id prefix of headless visual captures (`visual-<conversationId>`): never restored. */
const VISUAL_CAPTURE_PROCESS_PREFIX = 'visual-';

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
            && !record.processId.startsWith(VISUAL_CAPTURE_PROCESS_PREFIX)
            && record.port !== options.idePort
            && options.now - record.touchedAt <= windowMs
            && options.livenessOf(record) !== 'alive')
        .sort((left, right) => right.touchedAt - left.touchedAt)
        .slice(0, maxCandidates);
}

/** How a restore target is looked up when no launch plan was stored: the headless capture's app detection. */
export type QaapPreviewRestoreDetector = (root: string) => QaapHeadlessCaptureAppTarget | undefined;

export type QaapPreviewRestoreLaunch =
    | { readonly ok: true; readonly cwd: string; readonly command: string; readonly args: readonly string[] }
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
        return { ok: true, cwd: stored.cwd, command: argv.command, args: [...argv.args] };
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
        // Entries of expired or released previews go; the window is measured from the stored `savedAt`
        // (kept across restores), not from the registry's `touchedAt`, which every attach renews.
        const expired = new Set(this.store.load().filter(entry => entry.savedAt < cutoff).map(entry => entry.previewId));
        this.store.prune(entry => live.has(entry.previewId) && entry.savedAt >= cutoff);
        const stored = new Map(this.store.load().map(entry => [entry.previewId, entry] as const));
        const windowed = records
            .filter(record => !expired.has(record.previewId))
            .map(record => {
                const entry = stored.get(record.previewId);
                return entry ? { ...record, touchedAt: entry.savedAt } : record;
            });
        const candidates = selectQaapPreviewRestoreCandidates(windowed, {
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
        // The original save time is kept: a restart must not renew the 24 h restore window.
        const status = await this.supervisor.start(
            launch.cwd,
            record.port,
            identity,
            { command: launch.command, args: [...launch.args] },
            { autoRestart: 'never', detached: true, restoredSavedAt: stored?.savedAt ?? record.touchedAt },
        );
        if (status === 'exited') {
            console.warn(`${LOG_PREFIX} preview ${record.previewId} did not start`);
            return;
        }
        const pid = this.supervisor.describe(record.previewId)?.processId;
        if (pid === undefined) {
            this.supervisor.stop(record.previewId);
            console.info(`${LOG_PREFIX} skipped preview ${record.previewId}: the restarted dev server has no process id`);
            return;
        }
        if (!this.registry.attachProcess(record.previewId, record.ownerLogin, pid)) {
            // The record was released while the child was spawning: nothing may keep running for it.
            this.supervisor.stop(record.previewId);
            console.info(`${LOG_PREFIX} skipped preview ${record.previewId}: its registry record was released during the restart`);
            return;
        }
        console.info(`${LOG_PREFIX} restored preview`, { previewId: record.previewId, root: record.root, port: record.port });
        this.scheduleTimer(() => {
            this.checkRestoredListening(record.previewId, record.port).catch(error => console.warn(`${LOG_PREFIX} port check failed:`, error));
        }, this.portCheckDelayMs);
    }

    /** Delay before a restored preview must answer on its port. Overridable for tests. */
    protected readonly portCheckDelayMs: number = QAAP_PREVIEW_RESTORE_PORT_CHECK_MS;

    /** Timer seam: the port check is scheduled through it so tests can run it without waiting. */
    protected scheduleTimer(callback: () => void, ms: number): void {
        setTimeout(callback, ms).unref?.();
    }

    /**
     * Stops a restored child that still never listened on its port. A guessed command may bind another port and
     * would otherwise stay orphaned. A child that exited, or was replaced, in the meantime is left alone.
     */
    protected async checkRestoredListening(previewId: string, port: number): Promise<void> {
        if (!this.isSupervisedAndRunning(previewId)) {
            return;
        }
        if (await this.probeAccepts(port)) {
            return;
        }
        if (!this.isSupervisedAndRunning(previewId)) {
            return;
        }
        this.supervisor.stop(previewId);
        console.warn(`${LOG_PREFIX} stopped preview ${previewId} : it never listened on port ${port}`);
    }

    protected isSupervisedAndRunning(previewId: string): boolean {
        const snapshot = this.supervisor.describe(previewId);
        return snapshot !== undefined && snapshot.status !== 'exited';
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
