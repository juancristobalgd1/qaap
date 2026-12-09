// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { isRelayedExternalTaskOrigin, type QaapRelayedExternalTaskOutboxPage } from '../common/qaap-external-task';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapExternalTaskStore } from './qaap-external-task-store';

/**
 * Tenant side of the relayed statuses (doc/qaap-external-task-linear.md, "Vuelta"): what the notifier queued for
 * Linear or Slack, read and acknowledged by the control plane. It only reports; the control plane treats every field
 * as untrusted and writes the words itself.
 */
@injectable()
export class QaapExternalTaskOutbox {

    @inject(QaapExternalTaskStore)
    protected readonly tasks: QaapExternalTaskStore;

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    page(limit: number = 100): QaapRelayedExternalTaskOutboxPage {
        const active = this.store.list(undefined)
            .filter(summary => !!summary.externalTask && isRelayedExternalTaskOrigin(summary.externalTask) && !summary.archived && summary.status === 'streaming')
            .map(summary => (summary.externalTask as { handle: string }).handle);
        return { entries: this.tasks.listOutbox(limit), active: [...new Set(active)] };
    }

    ack(seqs: readonly number[]): number {
        return this.tasks.ackOutbox(seqs);
    }
}
