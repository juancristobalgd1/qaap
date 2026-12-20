// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import type { QaapHandoffDeviceRequest } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapCloudHandoffDesktopClient, type QaapPulledConversation } from './qaap-cloud-handoff-desktop-client';

/** The message a conversation continues with when its turn was cancelled in the cloud to move here. */
const CONTINUATION_MESSAGE = 'This conversation was moved from the cloud to this computer while a turn was running, so that turn was stopped. '
    + 'Check the working tree (git status and git diff) to see where it stopped, then continue and finish the task.';
const ACK_RETRY_DELAYS_MS: readonly number[] = [0, 1_000, 3_000];

/**
 * The desktop's side of "Move to <device>" (`doc/qaap-move-to-device-handoff.md`): takes what the cloud queued for this
 * computer, one family at a time. Everything of a family arrives or nothing does:
 *
 * 1. Each member is taken in order: a conversation this computer sent to the cloud earlier comes back through the normal
 *    bring-back, one born in the cloud is pulled (the repository is cloned into the canonical workspace path when missing).
 * 2. If any member fails, the pulled ones are thrown away, the ones already returned go back to the cloud, and the cloud is
 *    told so (it puts the rest back as they were and tells the phone).
 * 3. Only when the whole family is here the cloud is told "ok" for the pulled members, and the turns that were running in the
 *    cloud continue here with a message.
 */
@injectable()
export class QaapDeviceHandoffService {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapCloudHandoffDesktopClient)
    protected readonly client: QaapCloudHandoffDesktopClient;

    /** Request ids being handled now (the same request delivered twice is not taken twice). */
    protected readonly handling = new Set<string>();

    protected log(message: string): void {
        console.info(`[qaap-device-handoff] ${message}`);
    }

    protected sleep(ms: number): Promise<void> {
        return ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();
    }

    /** Takes every request of one poll answer, family by family (the answer lists a family root first). */
    async handleRequests(requests: readonly QaapHandoffDeviceRequest[]): Promise<void> {
        const families = new Map<string, QaapHandoffDeviceRequest[]>();
        for (const request of requests) {
            if (this.handling.has(request.requestId)) {
                continue;
            }
            const family = families.get(request.rootConversationId);
            if (family) {
                family.push(request);
            } else {
                families.set(request.rootConversationId, [request]);
            }
        }
        for (const family of families.values()) {
            for (const request of family) {
                this.handling.add(request.requestId);
            }
            try {
                await this.handleFamily(family);
            } finally {
                for (const request of family) {
                    this.handling.delete(request.requestId);
                }
            }
        }
    }

    protected async handleFamily(family: readonly QaapHandoffDeviceRequest[]): Promise<void> {
        this.log(`taking family ${family[0].rootConversationId}: ${family.length} conversation(s)`);
        const pulled: Array<{ readonly request: QaapHandoffDeviceRequest; readonly pulled: QaapPulledConversation }> = [];
        const returned: QaapHandoffDeviceRequest[] = [];
        try {
            for (const request of family) {
                if (request.kind === 'return') {
                    await this.client.bringBack(request.conversationId, { single: true });
                    returned.push(request);
                    this.log(`returned ${request.conversationId} from the cloud`);
                } else {
                    pulled.push({ request, pulled: await this.client.pullFromCloud(request) });
                }
            }
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            this.log(`family ${family[0].rootConversationId} failed: ${reason}; rolling back`);
            await this.rollBack(family, pulled, returned, reason);
            return;
        }
        for (const { request } of pulled) {
            await this.acknowledge(request, { ok: true });
        }
        for (const request of returned) {
            // Already final in the cloud (the export finished it): the answer only closes the request.
            await this.acknowledge(request, { ok: true }).catch(() => undefined);
        }
        for (const request of family) {
            if (request.continuation) {
                try {
                    this.store.postUserMessage(request.conversationId, CONTINUATION_MESSAGE);
                    this.log(`continuing ${request.conversationId} here (its cloud turn was stopped)`);
                } catch (error) {
                    this.log(`could not continue ${request.conversationId}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        }
        this.log(`family ${family[0].rootConversationId} is here`);
    }

    /** Puts everything back where it was: nothing of the family stays split between the two sides. */
    protected async rollBack(family: readonly QaapHandoffDeviceRequest[],
        pulled: ReadonlyArray<{ readonly request: QaapHandoffDeviceRequest; readonly pulled: QaapPulledConversation }>,
        returned: readonly QaapHandoffDeviceRequest[], reason: string): Promise<void> {
        for (const { pulled: conversation } of [...pulled].reverse()) {
            await this.client.discardPulled(conversation).catch(error => this.log(`could not discard ${conversation.conversationId}: ${String(error)}`));
        }
        for (const request of [...returned].reverse()) {
            await this.client.moveToCloud(request.conversationId, { single: true })
                .catch(error => this.log(`could not send ${request.conversationId} back to the cloud: ${error instanceof Error ? error.message : String(error)}`));
        }
        const done = new Set(returned.map(request => request.requestId));
        for (const request of family) {
            if (!done.has(request.requestId)) {
                await this.acknowledge(request, { ok: false, error: reason }, 1).catch(() => undefined);
            }
        }
    }

    /** The answer to the cloud, tried again a couple of times: a lost "ok" would let the cloud's timeout undo the move. */
    protected async acknowledge(request: QaapHandoffDeviceRequest, outcome: { readonly ok: boolean; readonly error?: string }, attempts = ACK_RETRY_DELAYS_MS.length): Promise<void> {
        let lastError: unknown;
        for (let attempt = 0; attempt < attempts; attempt++) {
            await this.sleep(ACK_RETRY_DELAYS_MS[attempt]);
            try {
                await this.client.acknowledgeDeviceRequest(request, outcome);
                return;
            } catch (error) {
                lastError = error;
            }
        }
        this.log(`could not acknowledge ${request.conversationId} (${outcome.ok ? 'ok' : 'error'}): ${lastError instanceof Error ? lastError.message : String(lastError)}`);
        throw lastError;
    }
}
