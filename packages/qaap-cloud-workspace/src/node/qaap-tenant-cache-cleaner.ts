// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import * as fs from 'fs';
import * as path from 'path';
import { resolveQaapTenantUserRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantActivityTracker } from './qaap-tenant-activity-tracker';
import { QAAP_TENANT_AGENT_STORAGE_CACHE_DIRNAME, QAAP_TENANT_AGENT_STORAGE_DIRNAME } from './qaap-tenant-agent-storage-env';
import { QaapTenantRuntimeStore, type QaapTenantRuntimeRecord } from './qaap-tenant-runtime-store';

/** An account untouched for this long loses its download caches; coming back only costs downloading them again. */
export const QAAP_TENANT_CACHE_IDLE_MS = 14 * 24 * 60 * 60 * 1000;

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 10 * 60 * 1000;

/**
 * Empties the download caches (npm, pnpm, pip, browsers…) of accounts nobody used for two weeks: 5 to 7 GB each, more
 * than a Free account's whole plan. Projects, conversations, sign-ins and installed agents are not touched.
 */
@injectable()
export class QaapTenantCacheCleaner implements BackendApplicationContribution {

    @inject(QaapDockerOrchestrator)
    protected readonly docker: QaapDockerOrchestrator;

    @inject(QaapTenantRuntimeStore)
    protected readonly store: QaapTenantRuntimeStore;

    @inject(QaapTenantActivityTracker)
    protected readonly activity: QaapTenantActivityTracker;

    protected timers: NodeJS.Timeout[] = [];
    protected running = false;

    onStart(): void {
        if (isQaapTenantBackendMode() || !this.docker.isEnabled() || !this.docker.isBackendPerTenantEnabled()) {
            return;
        }
        const run = (): void => {
            this.clean().catch(error => console.warn('[qaap-caches] could not look for idle accounts:', error instanceof Error ? error.message : String(error)));
        };
        this.timers = [setTimeout(run, FIRST_CHECK_MS), setInterval(run, CHECK_INTERVAL_MS)];
        this.timers.forEach(timer => timer.unref?.());
    }

    onStop(): void {
        this.timers.forEach(timer => clearTimeout(timer));
        this.timers = [];
    }

    /** One account at a time: this is background work on the disk everybody shares. */
    async clean(now = Date.now()): Promise<void> {
        if (this.running) {
            return;
        }
        this.running = true;
        try {
            const candidates = this.store.list().filter(record => this.isIdle(record, now));
            if (candidates.length === 0) {
                return;
            }
            const alive = new Set((await this.docker.listManagedTenantContainers())
                .filter(container => container.running || container.paused)
                .map(container => container.tenantLogin));
            for (const { tenantLogin } of candidates) {
                // Asked again: the owner may have come back while another account was being cleaned.
                const record = this.store.get(tenantLogin);
                if (!record || !this.isIdle(record, now) || alive.has(tenantLogin) || !await this.hasCaches(tenantLogin)) {
                    continue;
                }
                try {
                    await this.docker.clearTenantCaches(tenantLogin);
                    const current = this.store.get(tenantLogin) ?? record;
                    this.store.setState(tenantLogin, current.state, { cachesClearedAt: new Date(now).toISOString() });
                    console.info(`[qaap-caches] emptied the download caches of idle account ${tenantLogin}`);
                } catch (error) {
                    console.warn(`[qaap-caches] ${tenantLogin}:`, error instanceof Error ? error.message : String(error));
                }
            }
        } finally {
            this.running = false;
        }
    }

    /** Only a runtime that was stopped, with a known last use, and not cleaned since. */
    protected isIdle(record: QaapTenantRuntimeRecord, now: number): boolean {
        const lastActivity = Date.parse(record.lastActivityAt ?? '');
        if ((record.state !== 'stopped' && record.state !== 'destroyed') || !Number.isFinite(lastActivity)) {
            return false;
        }
        const clearedAt = Date.parse(record.cachesClearedAt ?? '');
        return now - lastActivity >= QAAP_TENANT_CACHE_IDLE_MS
            && !(clearedAt >= lastActivity)
            && !this.activity.isProtected(record.tenantLogin, now);
    }

    /** Both must be real directories: a link in either place would point the cleaning at other files of the account. */
    protected async hasCaches(tenantLogin: string): Promise<boolean> {
        const storage = path.join(resolveQaapTenantUserRoot(tenantLogin), QAAP_TENANT_AGENT_STORAGE_DIRNAME);
        for (const directory of [storage, path.join(storage, QAAP_TENANT_AGENT_STORAGE_CACHE_DIRNAME)]) {
            if (!await fs.promises.lstat(directory).then(stat => stat.isDirectory(), () => false)) {
                return false;
            }
        }
        return true;
    }
}
