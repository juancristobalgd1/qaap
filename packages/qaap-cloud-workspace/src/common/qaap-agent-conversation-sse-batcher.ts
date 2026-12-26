// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapAgentConversationEvent } from './qaap-agent-conversation';
import { mergeAgentMessageWireDeltas } from './qaap-agent-wire-delta-merge';

/** Coalesce bursty transcript SSE frames to ~40 fps server-side. */
export const QAAP_CONVERSATION_SSE_BATCH_MS = 24;

type MessageFrame = Extract<QaapAgentConversationEvent, { type: 'message' | 'message_delta' }>;

function messageKey(event: MessageFrame): string {
    return `${event.conversationId}\0${event.type === 'message' ? event.message.id : event.messageId}`;
}

/**
 * Batches high-frequency `message` / `message_delta` / streaming `updated` events while keeping
 * lifecycle transitions immediate.
 */
export class QaapAgentConversationSseBatcher {

    protected flushTimer: ReturnType<typeof setTimeout> | undefined;
    /** `message` and `message_delta` frames in one list: a client must see them in the order they were produced. */
    protected pendingMessages: MessageFrame[] = [];
    protected readonly pendingUpdated = new Map<string, QaapAgentConversationEvent>();

    constructor(
        protected readonly emit: (event: QaapAgentConversationEvent) => void,
        protected readonly batchMs = QAAP_CONVERSATION_SSE_BATCH_MS,
    ) { }

    enqueue(event: QaapAgentConversationEvent): void {
        if (this.shouldEmitImmediately(event)) {
            this.flush();
            this.emit(event);
            return;
        }
        if (event.type === 'message') {
            if (event.message.role === 'user') {
                this.flush();
                this.emit(event);
                return;
            }
            this.addMessage(event);
            this.scheduleFlush();
            return;
        }
        if (event.type === 'message_delta') {
            this.addMessageDelta(event);
            this.scheduleFlush();
            return;
        }
        if (event.type === 'updated') {
            this.pendingUpdated.set(event.conversation.id, event);
            this.scheduleFlush();
            return;
        }
        this.flush();
        this.emit(event);
    }

    flush(): void {
        this.clearTimer();
        const messages = this.pendingMessages;
        this.pendingMessages = [];
        for (const event of messages) {
            this.emit(event);
        }
        for (const event of this.pendingUpdated.values()) {
            this.emit(event);
        }
        this.pendingUpdated.clear();
    }

    dispose(): void {
        this.flush();
    }

    /** A full message carries everything the pending frames of the same message do, so it takes their place. */
    protected addMessage(event: MessageFrame): void {
        const key = messageKey(event);
        const first = this.pendingMessages.findIndex(pending => messageKey(pending) === key);
        if (first < 0) {
            this.pendingMessages.push(event);
            return;
        }
        this.pendingMessages = this.pendingMessages.filter(pending => messageKey(pending) !== key);
        this.pendingMessages.splice(first, 0, event);
    }

    /** Merges into the latest pending frame of the message when that loses nothing; queues behind it otherwise. */
    protected addMessageDelta(event: Extract<MessageFrame, { type: 'message_delta' }>): void {
        const key = messageKey(event);
        for (let index = this.pendingMessages.length - 1; index >= 0; index--) {
            const pending = this.pendingMessages[index];
            if (messageKey(pending) !== key) {
                continue;
            }
            const delta = pending.type === 'message_delta' ? mergeAgentMessageWireDeltas(pending.delta, event.delta) : undefined;
            if (delta) {
                this.pendingMessages[index] = { ...event, delta };
                return;
            }
            break;
        }
        this.pendingMessages.push(event);
    }

    protected shouldEmitImmediately(event: QaapAgentConversationEvent): boolean {
        if (event.type === 'created' || event.type === 'deleted') {
            return true;
        }
        if (event.type === 'updated' && event.conversation.status !== 'streaming') {
            return true;
        }
        if (event.type === 'message' || event.type === 'message_delta') {
            return false;
        }
        return false;
    }

    protected scheduleFlush(): void {
        if (this.flushTimer !== undefined) {
            return;
        }
        this.flushTimer = setTimeout(() => {
            this.flushTimer = undefined;
            this.flush();
        }, this.batchMs);
    }

    protected clearTimer(): void {
        if (this.flushTimer !== undefined) {
            clearTimeout(this.flushTimer);
            this.flushTimer = undefined;
        }
    }
}
