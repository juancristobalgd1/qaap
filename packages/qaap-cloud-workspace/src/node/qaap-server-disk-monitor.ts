// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { resolveQaapReposRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { qaapDockerNamespace } from './qaap-docker-namespace';
import { QaapFeedbackService } from './qaap-feedback-service';

/** Used share of the disk that warns the operators: once at each level. */
export const QAAP_DISK_ALERT_LEVELS: readonly number[] = [80, 90, 95];
/** A level can warn again only after the use fell this many points below it, so hovering around it stays quiet. */
export const QAAP_DISK_ALERT_RESET_POINTS = 5;

const CHECK_INTERVAL_MS = 15 * 60 * 1000;
const FIRST_CHECK_MS = 60 * 1000;
const NAMESPACE = 'server-disk-monitor';
const WARNED_KEY = 'warned-level';
const BYTES_PER_GB = 1024 ** 3;

export interface QaapDiskUsage {
    /** As `df` shows it: used / (used + available to ordinary users). */
    readonly percent: number;
    readonly freeBytes: number;
    readonly totalBytes: number;
}

/**
 * Tells the operators (`QAAP_OPERATOR_LOGINS`) when the server's disk is filling up: a notice in the feedback inbox and
 * a push, at 80, 90 and 95 %. Runs on the control plane of production only: staging shares the same disk.
 */
@injectable()
export class QaapServerDiskMonitor implements BackendApplicationContribution {

    @inject(QaapDockerOrchestrator)
    protected readonly docker: QaapDockerOrchestrator;

    @inject(QaapFeedbackService)
    protected readonly feedback: QaapFeedbackService;

    protected timers: NodeJS.Timeout[] = [];
    protected sqlite: QaapSqliteStore | undefined;

    onStart(): void {
        if (!this.docker.isEnabled() || isQaapTenantBackendMode() || qaapDockerNamespace()) {
            return;
        }
        const run = (): void => {
            this.check().catch(error => console.warn('[qaap-disk] could not check the disk:', error instanceof Error ? error.message : String(error)));
        };
        this.timers = [setTimeout(run, FIRST_CHECK_MS), setInterval(run, CHECK_INTERVAL_MS)];
        this.timers.forEach(timer => timer.unref?.());
    }

    onStop(): void {
        this.timers.forEach(timer => clearTimeout(timer));
        this.timers = [];
    }

    async check(): Promise<void> {
        const usage = await this.readUsage();
        const warned = this.readWarnedLevel();
        const reached = [...QAAP_DISK_ALERT_LEVELS].reverse().find(level => usage.percent >= level) ?? 0;
        if (reached > warned) {
            console.warn(`[qaap-disk] the server disk is ${Math.floor(usage.percent)} % full`);
            this.feedback.submitServerNotice(this.title(usage), this.text(usage));
            // Stored after the notice: a failed one is tried again at the next check.
            this.writeWarnedLevel(reached);
            return;
        }
        // Each level is forgotten on its own: 95 → 89 % clears 95 but not 90, so going back to 90 % stays quiet.
        const remembered = [...QAAP_DISK_ALERT_LEVELS].reverse()
            .find(level => level <= warned && usage.percent >= level - QAAP_DISK_ALERT_RESET_POINTS) ?? 0;
        if (remembered !== warned) {
            this.writeWarnedLevel(remembered);
        }
    }

    protected title(usage: QaapDiskUsage): string {
        return nls.localize('theia/qaap/disk/title', 'Server disk {0} % full', Math.floor(usage.percent));
    }

    protected text(usage: QaapDiskUsage): string {
        return nls.localize(
            'theia/qaap/disk/text',
            'The server disk is {0} % full: {1} GB free of {2} GB. Free some space or add more before letting new users in.',
            Math.floor(usage.percent),
            Math.floor(usage.freeBytes / BYTES_PER_GB),
            Math.round(usage.totalBytes / BYTES_PER_GB),
        );
    }

    /** The projects' directory is a bind mount, so this measures the server's disk and not the container's layer. */
    protected async readUsage(): Promise<QaapDiskUsage> {
        const stats = await fs.promises.statfs(resolveQaapReposRoot());
        const used = stats.blocks - stats.bfree;
        const usable = used + stats.bavail;
        return {
            percent: usable > 0 ? used / usable * 100 : 0,
            freeBytes: stats.bavail * stats.bsize,
            totalBytes: stats.blocks * stats.bsize,
        };
    }

    protected readWarnedLevel(): number {
        const level = this.getSqlite().get<unknown>(WARNED_KEY);
        return typeof level === 'number' ? level : 0;
    }

    protected writeWarnedLevel(level: number): void {
        this.getSqlite().set(WARNED_KEY, level);
    }

    /** Persisted: a deploy restarts this process several times a day and must not repeat the warning. */
    protected getSqlite(): QaapSqliteStore {
        return this.sqlite ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(path.join(os.homedir(), '.qaap', 'server-disk-monitor.json')),
            namespace: NAMESPACE,
        });
    }
}
