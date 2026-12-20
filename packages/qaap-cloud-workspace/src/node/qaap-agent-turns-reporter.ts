// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { BackendApplicationContribution } from '@theia/core/lib/node';
import { isQaapDesktopRuntime } from '@theia/qaap-adapters/lib/common/qaap-desktop-runtime';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { isQaapHandoffMirror } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import type { QaapAgentConversationSummary } from '../common/qaap-agent-conversation';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapCloudHandoffTransport } from './qaap-cloud-handoff-transport';

/** Safety net: re-evaluates the tracked conversations in case a settle event was missed. */
const RECONCILE_INTERVAL_MS = 30_000;

/**
 * Desktop runtime only: tells the Electron main process how many LOCAL agent turns are running (a conversation that is
 * streaming or has active tasks; a mirror of a conversation running in the cloud does not count). Main uses the number
 * to keep the Mac awake ("Caffeinate while agents are running") and to hold back an automatic restart on update.
 * It does not depend on the cloud handoff flag. The count is only sent when it changes.
 */
@injectable()
export class QaapAgentTurnsReporter implements BackendApplicationContribution {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapCloudHandoffTransport)
    protected readonly transport: QaapCloudHandoffTransport;

    protected readonly running = new Set<string>();
    protected lastReported = 0;
    protected timer: NodeJS.Timeout | undefined;
    protected readonly disposables: Array<() => void> = [];

    onStart(): void {
        if (isQaapDesktopRuntime() && !isQaapTenantBackendMode()) {
            this.start();
        }
    }

    onStop(): void {
        this.stop();
    }

    start(): void {
        if (this.timer) {
            return;
        }
        const changes = this.store.onDidChange(event => {
            if (event.type === 'created' || event.type === 'updated') {
                this.track(event.conversation);
            }
        });
        this.disposables.push(() => changes.dispose());
        const settles = this.store.onDidSettleTurn(settlement => this.reevaluate(settlement.conversationId));
        this.disposables.push(() => settles.dispose());
        this.timer = setInterval(() => this.reconcile(), RECONCILE_INTERVAL_MS);
        this.timer.unref();
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
        for (const dispose of this.disposables.splice(0)) {
            dispose();
        }
        this.running.clear();
        this.report();
    }

    protected isRunning(summary: Pick<QaapAgentConversationSummary, 'id' | 'status' | 'handoff'>): boolean {
        if (isQaapHandoffMirror(summary.handoff)) {
            return false;
        }
        return summary.status === 'streaming' || this.store.getActiveTaskIdsForConversation(summary.id).length > 0;
    }

    protected track(summary: QaapAgentConversationSummary): void {
        if (this.isRunning(summary)) {
            this.running.add(summary.id);
        } else {
            this.running.delete(summary.id);
        }
        this.report();
    }

    protected reevaluate(conversationId: string): void {
        const conversation = this.store.get(conversationId, { compact: true });
        if (conversation && this.isRunning(conversation)) {
            this.running.add(conversationId);
        } else {
            this.running.delete(conversationId);
        }
        this.report();
    }

    protected reconcile(): void {
        for (const id of [...this.running]) {
            this.reevaluate(id);
        }
    }

    protected report(): void {
        if (this.running.size !== this.lastReported) {
            this.lastReported = this.running.size;
            this.transport.reportAgentTurns?.(this.lastReported);
        }
    }
}
