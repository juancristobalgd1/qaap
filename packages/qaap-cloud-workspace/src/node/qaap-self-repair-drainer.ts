// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { QaapBackgroundWorkGate } from '@theia/qaap-shared-core/lib/node/qaap-background-work-gate';
import type { BackendApplicationContribution } from '@theia/core/lib/node';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapSelfRepairOutbox, QAAP_SELF_REPAIR_OUTBOX_CAPACITY } from './qaap-self-repair-outbox';
import { parseQaapSelfRepairReport, type QaapSelfRepairReport } from './qaap-self-repair-report';
import { QaapSelfRepairReporter } from './qaap-self-repair-reporter';

export const QAAP_SELF_REPAIR_DRAIN_INTERVAL_MS = 60_000;
const QAAP_SELF_REPAIR_DRAIN_TENANT_TIMEOUT_MS = 2_000;

/**
 * Collects "Qaap repair" reports where the GitHub credentials live and files them: its own outbox (a single backend,
 * or the control plane itself) plus, on the control plane of a backend-per-tenant deployment, every running tenant
 * backend's outbox. Idle unless {@link QaapSelfRepairReporter.isConfigured}; never runs in a tenant backend.
 */
@injectable()
export class QaapSelfRepairDrainer implements BackendApplicationContribution {

    @inject(QaapSelfRepairOutbox)
    protected readonly outbox: QaapSelfRepairOutbox;

    @inject(QaapSelfRepairReporter)
    protected readonly reporter: QaapSelfRepairReporter;

    @inject(QaapDockerOrchestrator)
    protected readonly docker: QaapDockerOrchestrator;

    @inject(QaapBackgroundWorkGate) @optional()
    protected readonly workGate: QaapBackgroundWorkGate | undefined;

    protected timer: NodeJS.Timeout | undefined;
    protected ticking = false;

    onStart(): void {
        if (!this.isEnabled()) {
            return;
        }
        this.timer = setInterval(() => { void this.tick(); }, QAAP_SELF_REPAIR_DRAIN_INTERVAL_MS);
        this.timer.unref?.();
    }

    onStop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    isEnabled(): boolean {
        return !isQaapTenantBackendMode() && this.reporter.isConfigured();
    }

    /** One round: drain everything, then file. Exposed for tests. */
    async tick(): Promise<void> {
        if (this.ticking) {
            return;
        }
        // Deploy drain or shutdown: no new outbound work; the outboxes keep their entries for the next tick.
        if (this.workGate?.shouldStartNewWork() === false) {
            return;
        }
        this.ticking = true;
        try {
            const reports: QaapSelfRepairReport[] = [...this.outbox.drain()];
            if (this.docker.isBackendPerTenantEnabled()) {
                for (const owner of await this.runningTenantLogins()) {
                    reports.push(...await this.drainTenant(owner));
                }
            }
            await this.reporter.file(reports);
        } catch (error) {
            console.warn(`[qaap-self-repair] drain failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.ticking = false;
        }
    }

    protected async runningTenantLogins(): Promise<string[]> {
        const containers = await this.docker.listManagedTenantContainers();
        return [...new Set(containers
            .filter(container => container.kind === 'backend' && container.running && !container.paused && !!container.tenantLogin)
            .map(container => container.tenantLogin!.toLowerCase()))];
    }

    /** The tenant's queued reports, re-validated and capped; nothing on any failure. */
    protected async drainTenant(owner: string): Promise<QaapSelfRepairReport[]> {
        try {
            const body = await this.docker.fetchTenantSelfRepairOutbox(owner, QAAP_SELF_REPAIR_DRAIN_TENANT_TIMEOUT_MS);
            const raw = (body as { entries?: unknown } | undefined)?.entries;
            return Array.isArray(raw)
                ? raw.slice(0, QAAP_SELF_REPAIR_OUTBOX_CAPACITY)
                    .map(entry => parseQaapSelfRepairReport(entry))
                    .filter((entry): entry is QaapSelfRepairReport => entry !== undefined)
                : [];
        } catch {
            return [];
        }
    }
}
