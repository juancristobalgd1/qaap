// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { randomUUID } from 'crypto';
import { inject, injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import type { QaapHandoffDeviceRequest } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapHandoffFamilyContinuation } from './qaap-handoff-family-continuation';
import { QaapCloudHandoffDesktopClient, type QaapPulledConversation } from './qaap-cloud-handoff-desktop-client';
import { QaapAutoCloudHandoffSettingsStore } from './qaap-auto-cloud-handoff-settings-store';
import { conversationHeads } from './qaap-tracked-conversation-map';

/** The message a conversation continues with when its turn was cancelled in the cloud to move here. */
const CONTINUATION_MESSAGE = 'This conversation was moved from the cloud to this computer while a turn was running, so that turn was stopped. '
    + 'Check the working tree (git status and git diff) to see where it stopped, then continue and finish the task.';
const ACK_RETRY_DELAYS_MS: readonly number[] = [0, 1_000, 3_000];
/** How often the cloud is told "still working on it" (its window is 2 minutes). */
const CLAIM_EVERY_MS = 30_000;
/** An arrival that was never confirmed is looked at again after this long. */
const STALE_ARRIVAL_MS = 10 * 60_000;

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

    @inject(QaapAutoCloudHandoffSettingsStore)
    protected readonly settings: QaapAutoCloudHandoffSettingsStore;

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
        if (!this.settings.get().acceptRemoteTasks) {
            // Switched off in Settings → Remote: refused before anything is cloned or written; the cloud keeps the tasks.
            for (const request of requests) {
                this.log(`refused ${request.conversationId}: this computer does not accept remote tasks`);
                await this.acknowledge(request, {
                    ok: false, declined: true,
                    error: nls.localize('theia/qaap/handoff/deviceDeclinesRemote', 'This computer does not accept remote tasks.'),
                }, 1).catch(() => undefined);
            }
            return;
        }
        await this.discardStaleArrivals().catch(() => undefined);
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
        // "Still working on it": the cloud's 2 minute window for the family keeps being renewed until everything is settled.
        const stopClaims = this.startClaims(family);
        try {
            try {
                this.preflight(family);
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
            // Nothing is writable here yet: a pulled conversation becomes writable only when the cloud confirms it.
            for (let index = 0; index < pulled.length; index++) {
                try {
                    await this.acknowledge(pulled[index].request, { ok: true });
                    // A new task keeps its arrival marker until its first turn is posted (see startFirstTurn).
                    if (!pulled[index].request.firstTurn) {
                        this.client.finalizeArrival(pulled[index].pulled.conversationId);
                    }
                } catch (error) {
                    this.log(`acknowledging ${pulled[index].request.conversationId} failed (${error instanceof Error ? error.message : String(error)}); rolling back`);
                    await this.rollBackAfterAckFailure(family, pulled, returned, index, error);
                    return;
                }
            }
            for (const request of returned) {
                // Already final in the cloud (the export finished it): the answer only closes the request.
                await this.acknowledge(request, { ok: true }).catch(() => undefined);
            }
            // The whole family is here and confirmed: the tasks the phone sent to this computer may now be controlled from the phone.
            for (const request of family) {
                this.markRemoteControl(request.conversationId, request.requestId);
            }
            // Every member with unfinished work continues here (not only the root), helpers before the conversation that
            // delegated to them; that one is told its subtasks came along, so it does not delegate them again.
            const members = family.map(request => this.store.get(request.conversationId)).filter((member): member is NonNullable<typeof member> => !!member);
            for (const request of QaapHandoffFamilyContinuation.helpersFirst(family, id => this.store.get(id)?.parentConversationId)) {
                if (request.firstTurn) {
                    this.startFirstTurn(request.conversationId);
                } else if (request.continuation) {
                    try {
                        this.store.postUserMessage(request.conversationId, QaapHandoffFamilyContinuation.messageFor(
                            CONTINUATION_MESSAGE, QaapHandoffFamilyContinuation.childrenOf(members, request.conversationId)));
                        this.log(`continuing ${request.conversationId} here (its cloud turn was stopped)`);
                    } catch (error) {
                        this.log(`could not continue ${request.conversationId}: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }
            }
            this.log(`family ${family[0].rootConversationId} is here`);
        } finally {
            stopClaims();
        }
    }

    /**
     * A new task started on another device: its own first message runs as the first turn, posted once. The message is taken
     * off the copy and the arrival marker cleared in the same write that the turn is posted in, so a restart finds either
     * the marker (and starts the turn again, not yet posted) or the posted turn, never both. The turn uses the conversation's
     * stored model, agent, effort and approval settings, the same ones the phone chose and the cloud holds, so nothing
     * becomes more permissive here. A failed start keeps the message in the conversation as an unanswered message the user
     * can resend, and the conversation is writable.
     */
    protected startFirstTurn(conversationId: string): void {
        const conv = this.store.get(conversationId);
        const marker = conv?.handoff?.arriving?.firstTurn;
        const first = marker ? conv?.messages.find(message => message.id === marker.messageId) : undefined;
        if (!conv || !first || typeof first.content !== 'string') {
            this.log(`could not start ${conversationId}: the cloud sent no first message`);
            this.client.finalizeArrival(conversationId);
            return;
        }
        const content = first.content;
        this.store.updateHandoffConversation(conversationId, current => {
            const { arriving: _arriving, ...handoff } = current.handoff!;
            return { ...current, messages: current.messages.filter(message => message.id !== first.id), handoff };
        });
        try {
            this.store.postUserMessage(conversationId, content);
            this.log(`started ${conversationId} with its first message`);
        } catch (error) {
            this.log(`could not start ${conversationId}: ${error instanceof Error ? error.message : String(error)}`);
            this.store.updateHandoffConversation(conversationId, current => ({
                ...current, messages: [...current.messages, { id: randomUUID(), role: 'user', content, createdAt: Date.now() }],
            }));
        }
    }

    /**
     * Marks a task the phone sent to this computer (a request of the cloud, which only the phone's "Move to" makes). The marker is a
     * top-level field: the handoff state is rebuilt by the moves and must not drop it. The live publisher and the remote commands
     * act only on conversations with this marker.
     */
    protected markRemoteControl(conversationId: string, requestId: string): void {
        this.store.updateHandoffConversation(conversationId, current => ({
            ...current,
            remoteControl: { requestId, since: Date.now() },
        }));
    }

    /** Everything that can refuse refuses before anything moves: a member that came from here must still be here and idle. */
    protected preflight(family: readonly QaapHandoffDeviceRequest[]): void {
        for (const request of family) {
            if (request.kind !== 'return') {
                continue;
            }
            const conv = this.store.get(request.conversationId);
            if (!conv) {
                throw new Error(`"${request.conversationId}" is not on this computer any more`);
            }
            if (conv.status === 'streaming' || this.store.getActiveTaskIdsForConversation(conv.id).length > 0) {
                throw new Error(`"${conv.title || conv.id}" is busy on this computer, so the family did not move`);
            }
        }
    }

    protected scheduleClaim(job: () => void, ms: number): unknown {
        const timer = setInterval(job, ms);
        timer.unref?.();
        return timer;
    }

    protected cancelClaim(timer: unknown): void {
        clearInterval(timer as ReturnType<typeof setInterval>);
    }

    /** Renews the request's deadline now and every {@link CLAIM_EVERY_MS} until the returned function is called. */
    protected startClaims(family: readonly QaapHandoffDeviceRequest[]): () => void {
        const claim = (): void => {
            for (const request of family) {
                this.client.claimDeviceRequest(request).catch(() => undefined);
            }
        };
        claim();
        const timer = this.scheduleClaim(claim, CLAIM_EVERY_MS);
        return () => this.cancelClaim(timer);
    }

    /**
     * An acknowledgement failed part-way. The ones the cloud confirmed go back to it, the one that failed is undone (when
     * the cloud says the request is gone it simply leaves; otherwise the cloud is told it failed, and if it had in fact
     * finished the move it receives the conversation again), the ones not yet acknowledged are discarded, and what was
     * returned goes back too: never half a family on each side, and nothing writable on both.
     */
    protected async rollBackAfterAckFailure(family: readonly QaapHandoffDeviceRequest[],
        pulled: ReadonlyArray<{ readonly request: QaapHandoffDeviceRequest; readonly pulled: QaapPulledConversation }>,
        returned: readonly QaapHandoffDeviceRequest[], failedIndex: number, error: unknown): Promise<void> {
        const restoredByCloud = error instanceof QaapHandoffError && error.code === 'stale_epoch';
        for (const { pulled: confirmed } of pulled.slice(0, failedIndex).reverse()) {
            await this.client.moveToCloud(confirmed.conversationId, { single: true })
                .catch(moveError => this.log(`could not send ${confirmed.conversationId} back to the cloud: ${moveError instanceof Error ? moveError.message : String(moveError)}`));
        }
        const failed = pulled[failedIndex];
        if (restoredByCloud) {
            this.log(`the cloud took ${failed.request.conversationId} back (its request timed out): discarding the copy here`);
            await this.client.discardPulled(failed.pulled);
        } else {
            await this.acknowledge(failed.request, { ok: false, error: 'could not confirm' }, 1).catch(() => undefined);
            // Did the cloud finish the move although its answer never came? Then it holds the conversation as moved here and
            // receives it again; if it restored the conversation itself there is nothing to send, only the copy to throw away.
            const lease = await this.client.lease(failed.pulled.conversationId).catch(() => undefined);
            const sent = lease?.state === 'local'
                ? await this.client.moveToCloud(failed.pulled.conversationId, { single: true }).then(() => true, () => false)
                : false;
            if (!sent) {
                await this.client.discardPulled(failed.pulled, { force: true });
            }
        }
        for (const { request, pulled: rest } of pulled.slice(failedIndex + 1)) {
            if (!restoredByCloud) {
                await this.acknowledge(request, { ok: false, error: 'the family did not arrive' }, 1).catch(() => undefined);
            }
            await this.client.discardPulled(rest);
        }
        for (const request of [...returned].reverse()) {
            await this.client.moveToCloud(request.conversationId, { single: true })
                .catch(moveError => this.log(`could not send ${request.conversationId} back to the cloud: ${moveError instanceof Error ? moveError.message : String(moveError)}`));
        }
        void family;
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

    /**
     * Copies left by an arrival nobody finished (a crash between the pull and the cloud's confirmation): the cloud decides.
     * If it recorded the move to this computer the copy becomes writable; otherwise it is thrown away.
     */
    async discardStaleArrivals(now = Date.now()): Promise<void> {
        await this.store.whenReady?.();
        for (const conv of [...conversationHeads(this.store.conversations)]) {
            const arriving = conv.handoff?.arriving;
            if (!arriving || now - arriving.since < STALE_ARRIVAL_MS || this.handling.has(arriving.requestId)) {
                continue;
            }
            try {
                const lease = await this.client.lease(conv.id);
                if (lease.state === 'local' && lease.epoch === conv.handoff!.epoch) {
                    // Confirmed by the cloud, so the phone sent it here: it may control it, as after an arrival without a restart.
                    this.markRemoteControl(conv.id, arriving.requestId);
                    if (arriving.firstTurn) {
                        // The cloud confirmed a new task whose turn never started: the turn starts now, once.
                        this.startFirstTurn(conv.id);
                        this.log(`started an arrival the cloud had confirmed: ${conv.id}`);
                    } else {
                        this.client.finalizeArrival(conv.id);
                        this.log(`finished an arrival the cloud had confirmed: ${conv.id}`);
                    }
                    continue;
                }
            } catch (error) {
                if (!(error instanceof QaapHandoffError) || error.code !== 'not_found') {
                    continue;
                }
            }
            // The discard reads the transcript (its message count), so the full copy is loaded only now.
            const full = this.store.get(conv.id);
            if (full && await this.client.discardArriving(full)) {
                this.log(`discarded an arrival nobody confirmed: ${conv.id}`);
            }
        }
    }

    /** The answer to the cloud, tried again a couple of times: a lost "ok" would let the cloud's timeout undo the move. */
    protected async acknowledge(request: QaapHandoffDeviceRequest,
        outcome: { readonly ok: boolean; readonly error?: string; readonly declined?: boolean }, attempts = ACK_RETRY_DELAYS_MS.length): Promise<void> {
        let lastError: unknown;
        for (let attempt = 0; attempt < attempts; attempt++) {
            await this.sleep(ACK_RETRY_DELAYS_MS[attempt]);
            try {
                await this.client.acknowledgeDeviceRequest(request, outcome);
                return;
            } catch (error) {
                lastError = error;
                if (error instanceof QaapHandoffError && error.code === 'stale_epoch') {
                    // The cloud no longer has the request: asking again cannot change that.
                    break;
                }
            }
        }
        this.log(`could not acknowledge ${request.conversationId} (${outcome.ok ? 'ok' : 'error'}): ${lastError instanceof Error ? lastError.message : String(lastError)}`);
        throw lastError;
    }
}
