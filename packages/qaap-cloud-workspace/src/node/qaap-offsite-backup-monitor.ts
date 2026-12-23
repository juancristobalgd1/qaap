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
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { qaapDockerNamespace } from './qaap-docker-namespace';
import { QaapFeedbackService } from './qaap-feedback-service';

/** Written by `scripts/qaap-vps-offsite-backup.sh` on the host; absent while no offsite copy is configured. */
export const QAAP_OFFSITE_BACKUP_STATUS_FILE = 'offsite-backup.json';
/** The copy is nightly: this leaves room for one slow night, not for a missed one. */
export const QAAP_OFFSITE_BACKUP_MAX_AGE_MS = 36 * 60 * 60 * 1000;
/** A restore drill takes minutes; one still unfinished after this has failed. */
export const QAAP_OFFSITE_DRILL_MAX_DURATION_MS = 6 * 60 * 60 * 1000;

const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const FIRST_CHECK_MS = 2 * 60 * 1000;
const NAMESPACE = 'offsite-backup-monitor';
const MAX_STATUS_BYTES = 4096;

type OffsiteProblem = 'copy' | 'drill';

interface OffsiteStatus {
    readonly lastSuccess?: string;
    readonly drillStarted?: string;
    readonly lastDrill?: string;
}

/**
 * Tells the operators when the offsite copies stop, or the monthly restore drill does not pass: a notice in the
 * feedback inbox and a push, once per incident. Runs where {@link QaapServerDiskMonitor} does.
 */
@injectable()
export class QaapOffsiteBackupMonitor implements BackendApplicationContribution {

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
            this.check().catch(error => console.warn('[qaap-offsite] could not check the copies:', error instanceof Error ? error.message : String(error)));
        };
        this.timers = [setTimeout(run, FIRST_CHECK_MS), setInterval(run, CHECK_INTERVAL_MS)];
        this.timers.forEach(timer => timer.unref?.());
    }

    onStop(): void {
        this.timers.forEach(timer => clearTimeout(timer));
        this.timers = [];
    }

    async check(now = Date.now()): Promise<void> {
        const status = await this.readStatus();
        if (!status) {
            return;
        }
        const lastSuccess = Date.parse(status.lastSuccess ?? '');
        if (Number.isFinite(lastSuccess) && now - lastSuccess > QAAP_OFFSITE_BACKUP_MAX_AGE_MS) {
            this.warnOnce('copy', status.lastSuccess!,
                nls.localize('theia/qaap/offsite/copyTitle', 'Offsite backup stopped'),
                nls.localize('theia/qaap/offsite/copyText',
                    'The last copy outside the server is from {0}. See /var/log/qaap-backup.log on the server.', this.formatDate(lastSuccess)));
        }
        const drillStarted = Date.parse(status.drillStarted ?? '');
        const lastDrill = Date.parse(status.lastDrill ?? '');
        const passed = Number.isFinite(lastDrill) && lastDrill >= drillStarted;
        if (Number.isFinite(drillStarted) && !passed && now - drillStarted > QAAP_OFFSITE_DRILL_MAX_DURATION_MS) {
            this.warnOnce('drill', status.drillStarted!,
                nls.localize('theia/qaap/offsite/drillTitle', 'Backup restore test failed'),
                nls.localize('theia/qaap/offsite/drillText',
                    'The restore test of {0} did not pass, so the offsite copy may not be usable. See /var/log/qaap-backup.log on the server.', this.formatDate(drillStarted)));
        }
    }

    /** `incident` is the date the problem hangs on: the next good copy or drill moves it, and with it the next warning. */
    protected warnOnce(problem: OffsiteProblem, incident: string, title: string, text: string): void {
        if (this.readWarned(problem) === incident) {
            return;
        }
        console.warn(`[qaap-offsite] ${title}: ${text}`);
        this.feedback.submitServerNotice(title, text);
        // Stored after the notice: a failed one is tried again at the next check.
        this.writeWarned(problem, incident);
    }

    protected formatDate(time: number): string {
        return new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    }

    protected async readStatus(): Promise<OffsiteStatus | undefined> {
        const file = path.join(os.homedir(), '.qaap', QAAP_OFFSITE_BACKUP_STATUS_FILE);
        let text: string;
        try {
            const stat = await fs.promises.lstat(file);
            if (!stat.isFile() || stat.size > MAX_STATUS_BYTES) {
                throw new Error('the status is not a small regular file');
            }
            text = await fs.promises.readFile(file, 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return undefined;
            }
            throw error;
        }
        return JSON.parse(text) as OffsiteStatus;
    }

    protected readWarned(problem: OffsiteProblem): string | undefined {
        return this.getSqlite().get<string>(problem);
    }

    protected writeWarned(problem: OffsiteProblem, incident: string): void {
        this.getSqlite().set(problem, incident);
    }

    protected getSqlite(): QaapSqliteStore {
        return this.sqlite ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(path.join(os.homedir(), '.qaap', 'offsite-backup-monitor.json')),
            namespace: NAMESPACE,
        });
    }
}
