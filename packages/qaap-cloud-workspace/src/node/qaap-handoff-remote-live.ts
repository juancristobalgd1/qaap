// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapHandoffMessageDocument } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import {
    QAAP_REMOTE_LIVE_ACTIVITY_LABEL_MAX,
    QAAP_REMOTE_LIVE_MAX_BYTES,
    QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES,
    QAAP_REMOTE_LIVE_MISSING_WINDOW,
    QAAP_REMOTE_LIVE_ORDER_MAX,
    type QaapRemoteLiveHeader,
    type QaapRemoteLiveState,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import { QaapHandoffError } from '@theia/qaap-shared-core/lib/node/qaap-handoff-snapshot';
import { collectDeliveredUserMessageIds, isPendingUserMessageDelivered } from '@theia/qaap-shared-core/lib/common/qaap-pending-user-messages-merge';
import type { QaapAgentMessage, QaapPendingUserMessage } from '../common/qaap-agent-conversation';

/** Longest title a live state keeps (the same bound as an imported conversation's title). */
const QAAP_REMOTE_LIVE_TITLE_MAX = 300;
/** Longest message id the cloud keeps (the same bound as an imported message's id). */
const QAAP_REMOTE_LIVE_MESSAGE_ID_MAX = 200;

/**
 * The fields of a live message the cloud keeps. Everything else is dropped, `contextPreamble` and the machine-local
 * ones (`taskId`, `runActive`, `attachments`) included: the tenant does not trust the computer either.
 */
export const QAAP_REMOTE_LIVE_MESSAGE_FIELDS = [
    'id', 'role', 'content', 'createdAt', 'clientMessageId', 'traceEvents', 'segments', 'turnVerdict', 'runUserMessageId',
    'runFinishedAt', 'error', 'turnAgentId', 'turnAgentModel', 'executionLocation', 'batchedFromMessageIds', 'batchedFromClientMessageIds',
] as const;

/** The queued messages one turn answered together: only ids, at most this many. An older computer does not send them. */
const QAAP_REMOTE_LIVE_BATCHED_FIELDS = ['batchedFromMessageIds', 'batchedFromClientMessageIds'] as const;
const QAAP_REMOTE_LIVE_BATCHED_MAX = 100;

/** What one accepted live push does to the task's messages. */
export interface QaapRemoteLiveMerge {
    /** The task's messages in the order of the push: an id absent from the order is gone (a rewind on the computer). */
    readonly messages: QaapAgentMessage[];
    /** The messages the push brought or replaced, in order: each one is announced as a `message` event. */
    readonly changed: QaapAgentMessage[];
    /**
     * The ids the cloud needs sent again: ids in the order it has no message for, and ids among the last
     * {@link QAAP_REMOTE_LIVE_MISSING_WINDOW} of the order whose revision differs from the one it holds.
     */
    readonly missing: string[];
}

function badRequest(key: string, text: string): QaapHandoffError {
    return new QaapHandoffError('bad_request', nls.localize(key, text));
}

/**
 * One message of a live push, as the cloud keeps it: the same checks as an imported message, the field list above, and
 * the size bound. Refused as a bad request when it does not pass.
 */
export function toQaapRemoteLiveStoredMessage(message: QaapHandoffMessageDocument): QaapAgentMessage {
    const source = (message ?? {}) as unknown as Record<string, unknown>;
    if (typeof source.id !== 'string' || !source.id || source.id.length > QAAP_REMOTE_LIVE_MESSAGE_ID_MAX
        || (source.role !== 'user' && source.role !== 'agent') || typeof source.content !== 'string' || typeof source.createdAt !== 'number') {
        throw badRequest('theia/qaap/handoff/invalidLiveMessage', 'Invalid message in a live update.');
    }
    const copy: Record<string, unknown> = {};
    for (const field of QAAP_REMOTE_LIVE_MESSAGE_FIELDS) {
        if (source[field] !== undefined) {
            copy[field] = source[field];
        }
    }
    for (const field of QAAP_REMOTE_LIVE_BATCHED_FIELDS) {
        const value = copy[field];
        const ids = Array.isArray(value)
            ? value.filter(id => typeof id === 'string' && id.length > 0 && id.length <= QAAP_REMOTE_LIVE_MESSAGE_ID_MAX).slice(0, QAAP_REMOTE_LIVE_BATCHED_MAX)
            : [];
        if (ids.length > 0) {
            copy[field] = ids;
        } else {
            delete copy[field];
        }
    }
    const stored = { ...copy, executionLocation: copy.executionLocation ?? 'local' } as unknown as QaapAgentMessage;
    if (Buffer.byteLength(JSON.stringify(stored), 'utf8') > QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES) {
        throw badRequest('theia/qaap/handoff/liveMessageTooLarge', 'A message in a live update is larger than the protocol maximum.');
    }
    return stored;
}

/** The live state as the cloud keeps it: only the known fields, each bounded. The values are data from the computer. */
export function sanitizeQaapRemoteLiveState(state: QaapRemoteLiveState): QaapRemoteLiveState {
    return {
        running: state.running,
        ...(state.waiting !== undefined ? { waiting: state.waiting } : {}),
        title: state.title.slice(0, QAAP_REMOTE_LIVE_TITLE_MAX),
        updatedAt: state.updatedAt,
        ...(state.turnStartedAt !== undefined ? { turnStartedAt: state.turnStartedAt } : {}),
        ...(state.activityLabel !== undefined ? { activityLabel: state.activityLabel.slice(0, QAAP_REMOTE_LIVE_ACTIVITY_LABEL_MAX) } : {}),
        ...(state.queuedCount !== undefined ? { queuedCount: state.queuedCount } : {}),
        ...(state.off !== undefined ? { off: state.off } : {}),
    };
}

/**
 * The queue the cloud copy shows after a push: the computer's, which is the only one that runs it. A mirror also writes this
 * queue (to continue the task if the computer goes away), so a message the computer already ran must leave it here too. A
 * message the cloud already holds keeps the mirror's full text. An older computer sends only the count: then the held
 * messages stay until they are in the transcript, or until the queue is empty.
 */
export function mergeQaapRemoteLiveQueue(held: readonly QaapPendingUserMessage[] | undefined, state: QaapRemoteLiveState,
    messages: readonly QaapAgentMessage[]): readonly QaapPendingUserMessage[] | undefined {
    if (!state.queuedCount) {
        return undefined;
    }
    const byId = new Map((held ?? []).map(message => [message.id, message]));
    const listed = (state.queued ?? []).map(({ id, clientMessageId, content, createdAt }): QaapPendingUserMessage => ({
        id, content, createdAt, ...byId.get(id), ...(clientMessageId ? { clientMessageId } : {}),
    }));
    const listedIds = new Set(listed.map(message => message.id));
    const unlisted = listed.length < state.queuedCount ? (held ?? []).filter(message => !listedIds.has(message.id)) : [];
    const delivered = collectDeliveredUserMessageIds(messages);
    const queue = [...listed, ...unlisted].filter(message => !isPendingUserMessageDelivered(message, delivered)).slice(0, state.queuedCount);
    return queue.length > 0 ? queue : undefined;
}

/**
 * Applies a live push to the task's messages. `existing` are the messages the cloud holds, `revisions` the revision it
 * holds for each of them (absent after a restart or a mirror: then every listed id counts as missing). The push's
 * messages are validated first; the order decides the new list. Pure: it changes nothing.
 * Refused as a bad request: an empty order for a task that has messages, a repeated id in the order, a size over the
 * protocol maximum, a message that fails the checks.
 */
export function mergeQaapRemoteLive(existing: readonly QaapAgentMessage[], revisions: ReadonlyMap<string, string>,
    header: QaapRemoteLiveHeader): QaapRemoteLiveMerge {
    const order = header.order;
    if (order.length > QAAP_REMOTE_LIVE_ORDER_MAX) {
        throw badRequest('theia/qaap/handoff/liveOrderTooLong', 'A live update lists too many messages.');
    }
    if (order.length === 0 && existing.length > 0) {
        throw badRequest('theia/qaap/handoff/liveOrderEmpty', 'A live update must list the messages of the task.');
    }
    const ids = new Set<string>();
    for (const [id] of order) {
        if (ids.has(id)) {
            throw badRequest('theia/qaap/handoff/liveOrderDuplicate', 'A live update lists a message more than once.');
        }
        ids.add(id);
    }
    let bytes = 0;
    const incoming = new Map<string, QaapAgentMessage>();
    for (const wire of header.messages) {
        const stored = toQaapRemoteLiveStoredMessage(wire);
        bytes += Buffer.byteLength(JSON.stringify(stored), 'utf8');
        if (bytes > QAAP_REMOTE_LIVE_MAX_BYTES) {
            throw badRequest('theia/qaap/handoff/liveTooLarge', 'The live update is larger than the protocol maximum.');
        }
        if (ids.has(wire.id)) {
            incoming.set(wire.id, stored);
        }
    }
    const current = new Map<string, QaapAgentMessage>();
    for (const message of existing) {
        current.set(message.id, message);
    }
    const messages: QaapAgentMessage[] = [];
    const changed: QaapAgentMessage[] = [];
    const missing = new Set<string>();
    const windowStart = order.length - QAAP_REMOTE_LIVE_MISSING_WINDOW;
    order.forEach(([id, revision], index) => {
        const fresh = incoming.get(id);
        if (fresh) {
            messages.push(fresh);
            if (!current.has(id) || revisions.get(id) !== revision) {
                changed.push(fresh);
            }
            return;
        }
        const kept = current.get(id);
        if (!kept) {
            missing.add(id);
            return;
        }
        messages.push(kept);
        if (index >= windowStart && revisions.get(id) !== revision) {
            missing.add(id);
        }
    });
    return { messages, changed, missing: [...missing] };
}

/**
 * The revisions the cloud holds after an accepted push: each message it now keeps and that the push brought carries the
 * revision the computer gave it; a message it kept without the push keeps the revision it held (so a gap stays a gap).
 */
export function nextQaapRemoteLiveRevisions(header: QaapRemoteLiveHeader, previous: ReadonlyMap<string, string>,
    messages: readonly QaapAgentMessage[]): Map<string, string> {
    const brought = new Set(header.messages.map(message => message.id));
    const kept = new Set(messages.map(message => message.id));
    const revisions = new Map<string, string>();
    for (const [id, revision] of header.order) {
        if (!kept.has(id)) {
            continue;
        }
        const held = brought.has(id) ? revision : previous.get(id);
        if (held !== undefined) {
            revisions.set(id, held);
        }
    }
    return revisions;
}
