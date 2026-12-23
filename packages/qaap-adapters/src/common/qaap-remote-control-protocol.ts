// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Remote live control of a task that was moved to a linked computer from the phone (`doc/qaap-move-to-device-handoff.md`).
 * The computer publishes the changed messages of the task to the cloud (the live view); the phone sends follow-up messages
 * and stops through the cloud to the computer, which answers each command. Types, limits, path helpers and pure validators
 * shared by the control plane, the tenant, the computer and the client.
 */

import { QAAP_HANDOFF_API_PATH, isQaapCloudHandoffEnabled } from './qaap-cloud-handoff-protocol';
import type { QaapConversationHandoffState, QaapHandoffMessageDocument } from './qaap-cloud-handoff-transfer-protocol';

// ---------------------------------------------------------------------------------------------------------------
// Limits and timings
// ---------------------------------------------------------------------------------------------------------------

/** Environment switch of the control plane: `0`, `false`, `off` or `no` turns remote control off (on when the handoff is on). */
export const QAAP_REMOTE_CONTROL_FLAG_ENV = 'QAAP_REMOTE_CONTROL';
/** Largest framed `device-live` body, in bytes. */
export const QAAP_REMOTE_LIVE_MAX_BYTES = 2 * 1024 * 1024;
/** Largest amount of changed messages one `device-live` push carries, as JSON. The rest goes in the next push. */
export const QAAP_REMOTE_LIVE_BATCH_BYTES = 1024 * 1024;
/** Minimum time between two pushes while the phone watches the transcript. */
export const QAAP_REMOTE_LIVE_WATCHED_INTERVAL_MS = 1500;
/** Interval of the state re-check while a transcript is watched (an approval prompt may not fire a store event). */
export const QAAP_REMOTE_LIVE_RECHECK_MS = 5000;
/** Longest follow-up message, in characters after trimming. */
export const QAAP_REMOTE_MESSAGE_MAX_CHARS = 32000;
/** Largest JSON body of a `remote-command` request, in UTF-8 bytes (the backends' global JSON parser stops at 100 KB). */
export const QAAP_REMOTE_MESSAGE_MAX_BODY_BYTES = 90000;
/** Life of a command on the mailbox: it is withdrawn if the computer has not taken it by then. */
export const QAAP_REMOTE_COMMAND_LIFE_MS = 30000;
/** How long the control plane holds a `remote-command` request open for the computer's answer. */
export const QAAP_REMOTE_COMMAND_HOLD_MS = 20000;
/** A delivered command that is not settled after this long is delivered again (at least once). */
export const QAAP_REMOTE_COMMAND_REDELIVER_MS = 5000;
/** Unsettled commands one device may hold at once; more is refused with `busy`. */
export const QAAP_REMOTE_MAX_UNSETTLED = 5;
/** A watch (the phone is looking at a transcript) lasts this long unless renewed. */
export const QAAP_REMOTE_WATCH_TTL_MS = 75000;
/** The phone renews a watch this often while it looks at the transcript. */
export const QAAP_REMOTE_WATCH_RENEW_MS = 20000;
/** A device poll whose answer arrives later than this after it started sat through a sleep: its commands are ignored. */
export const QAAP_REMOTE_POLL_MAX_AGE_MS = 45000;
/** Most message ids in the `order` list of a live push (the newest ones). */
export const QAAP_REMOTE_LIVE_ORDER_MAX = 5000;
/** The tenant asks for the missing revisions among the last this many ids of `order`. */
export const QAAP_REMOTE_LIVE_MISSING_WINDOW = 30;
/** Longest activity label of a live state, in characters. */
export const QAAP_REMOTE_LIVE_ACTIVITY_LABEL_MAX = 200;
/** Most queued messages a live state lists (`queuedCount` has the real number). */
export const QAAP_REMOTE_LIVE_QUEUED_MAX = 10;
/** Tool arguments and results, thoughts: bytes read from the start before trimming. */
export const QAAP_REMOTE_LIVE_TOOL_IN_BYTES = 16 * 1024;
/** Tool arguments and results, thoughts: bytes kept after trimming. */
export const QAAP_REMOTE_LIVE_TOOL_OUT_BYTES = 8 * 1024;
/** Message content: bytes read from the start before trimming. */
export const QAAP_REMOTE_LIVE_TEXT_IN_BYTES = 128 * 1024;
/** Message content: bytes kept after trimming. */
export const QAAP_REMOTE_LIVE_TEXT_OUT_BYTES = 64 * 1024;
/** A single live message larger than this is reduced by emptying its oldest tool results. */
export const QAAP_REMOTE_LIVE_MESSAGE_MAX_BYTES = 256 * 1024;
/** Revisions a computer remembers as acknowledged by the cloud. */
export const QAAP_REMOTE_LIVE_ACKED_MAX = 200;
/** Most results one `device-results` request carries. */
export const QAAP_REMOTE_RESULTS_MAX = 20;
/** A settled command answers the same way for a repeated request for this long. */
export const QAAP_REMOTE_SETTLED_ANSWER_MS = 5 * 60000;
/** Results a computer remembers by command id, so a duplicate command is answered without running it again. */
export const QAAP_REMOTE_RESULT_CACHE_MAX = 200;
/** Messages and stops one login may send per minute (control plane). */
export const QAAP_REMOTE_COMMAND_RATE_PER_MINUTE = 20;
/** Watches one login may send per minute (control plane). */
export const QAAP_REMOTE_WATCH_RATE_PER_MINUTE = 30;
/** Follow-up messages a computer accepts per conversation per minute. */
export const QAAP_REMOTE_PC_MESSAGES_PER_MINUTE = 10;
/** Burst of the `device-live` limiter, per login. */
export const QAAP_REMOTE_LIVE_RATE_BURST = 120;
/** Sustained rate of the `device-live` limiter, per login and second. */
export const QAAP_REMOTE_LIVE_RATE_PER_SECOND = 2;

// ---------------------------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------------------------

/**
 * `POST`, link token, JSON {@link QaapRemoteDeviceResultsRequest}: the computer's answers to the commands it took. Served by
 * the control plane.
 */
export const QAAP_HANDOFF_DEVICE_RESULTS_PATH = `${QAAP_HANDOFF_API_PATH}/device-results`;

/** Same conversations root as the transfer protocol (kept here so this module does not import it at run time). */
const REMOTE_CONVERSATIONS_PATH = `${QAAP_HANDOFF_API_PATH}/conversations`;

/** A conversation id as it may appear in a handoff route; same pattern as the transfer protocol's. */
const REMOTE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** `POST /:id/remote-command` JSON {@link QaapRemoteCommandRequest} (browser session of the owner) → {@link QaapRemoteCommandOutcome}. */
export const qaapRemoteCommandPath = (conversationId: string): string => `${REMOTE_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/remote-command`;
/** `POST /:id/remote-authorize` `{}` (assertion purpose `handoff`, tenant only) → {@link QaapRemoteAuthorizeResponse}. */
export const qaapRemoteAuthorizePath = (conversationId: string): string => `${REMOTE_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/remote-authorize`;
/** `POST /:id/device-live` framed body (link token): {@link QaapRemoteLiveHeader}, no bundle → {@link QaapRemoteLiveResponse}. */
export const qaapHandoffDeviceLivePath = (conversationId: string): string => `${REMOTE_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/device-live`;

// ---------------------------------------------------------------------------------------------------------------
// Computer → cloud: the live transcript
// ---------------------------------------------------------------------------------------------------------------

/** Body of `POST …/:id/device-live`: a framed request whose header is this, with an empty bundle. */
export interface QaapRemoteLiveHeader {
    readonly epoch: number;
    /** Strictly increasing per conversation: max(Date.now(), last + 1). */
    readonly seq: number;
    /** Every message id in order (newest {@link QAAP_REMOTE_LIVE_ORDER_MAX}) with an 8-hex revision of what the computer would send. */
    readonly order: ReadonlyArray<readonly [id: string, revision: string]>;
    /** Changed messages only. */
    readonly messages: readonly QaapHandoffMessageDocument[];
    readonly state: QaapRemoteLiveState;
}

/** A message that waits on the computer for the running turn to end. */
export interface QaapRemoteLiveQueuedMessage {
    readonly id: string;
    /** The same id its transcript message will carry: the queued row goes when that message arrives. */
    readonly clientMessageId?: string;
    readonly content: string;
    readonly createdAt: number;
}

/** The state of a task as the computer reports it. */
export interface QaapRemoteLiveState {
    readonly running: boolean;
    /** The turn is parked on a person: an approval, a question or a secret. */
    readonly waiting?: boolean;
    readonly title: string;
    readonly updatedAt: number;
    readonly turnStartedAt?: number;
    /** At most {@link QAAP_REMOTE_LIVE_ACTIVITY_LABEL_MAX} characters. */
    readonly activityLabel?: string;
    readonly queuedCount?: number;
    /** The oldest {@link QAAP_REMOTE_LIVE_QUEUED_MAX} queued messages. Absent from an older computer, which sends only the count. */
    readonly queued?: readonly QaapRemoteLiveQueuedMessage[];
    /** The computer's switch was turned off: the view stops here. */
    readonly off?: boolean;
}

/** The live state the cloud keeps on the conversation: the state plus the sequence number it was accepted with. */
export type QaapRemoteLiveView = QaapRemoteLiveState & {
    readonly seq: number;
    readonly at: number;
};

/** Answer of `device-live`: the ids the cloud has no message for, or holds with another revision, to be sent again. */
export interface QaapRemoteLiveResponse {
    readonly ok: true;
    readonly missing: readonly string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Phone → computer: commands
// ---------------------------------------------------------------------------------------------------------------

/** Body of the phone's `POST …/:id/remote-command`. `watch` is a flag, not a command. */
export interface QaapRemoteCommandRequest {
    /** A UUID made by the phone; the same id on a retry. */
    readonly commandId: string;
    readonly kind: 'message' | 'stop' | 'watch';
    /** Required for `message` (see {@link isQaapRemoteMessageText}); absent otherwise. */
    readonly message?: string;
}

/** One command as the computer receives it on its long poll. */
export interface QaapRemoteCommand {
    /** The phone's `commandId`. */
    readonly id: string;
    /** Per device, increasing; set by the control plane. */
    readonly seq: number;
    readonly conversationId: string;
    readonly epoch: number;
    readonly kind: 'message' | 'stop';
    readonly message?: string;
    /** Remaining life, in milliseconds, when this answer was written. */
    readonly expiresInMs: number;
}

/** A watch the computer receives on its long poll: the phone is looking at this transcript. */
export interface QaapRemoteWatch {
    readonly conversationId: string;
    readonly epoch: number;
    readonly ttlMs: number;
}

/** Why the computer refused a command. */
export type QaapRemoteRefusalReason = 'declined' | 'not_here' | 'stale_epoch' | 'moving' | 'expired' | 'not_controllable' | 'rate_limited' | 'failed';

/** The computer's answer to one command (`device-results`). */
export interface QaapRemoteDeviceResult {
    /** The command's id. */
    readonly id: string;
    readonly outcome: 'accepted' | 'stopped' | 'refused';
    readonly reason?: QaapRemoteRefusalReason;
}

/** Body of `POST /qaap/api/handoff/device-results` (link token): at most {@link QAAP_REMOTE_RESULTS_MAX} results. */
export interface QaapRemoteDeviceResultsRequest {
    readonly results: readonly QaapRemoteDeviceResult[];
}

/** What the phone is told about its command. `unconfirmed` means delivered, with no answer in time. */
export type QaapRemoteCommandOutcome =
    | { readonly outcome: 'accepted' | 'stopped' }
    | { readonly outcome: 'refused'; readonly reason: QaapRemoteRefusalReason }
    | { readonly outcome: 'unconfirmed' };

/** Error codes the phone can get from `remote-command` (`{ error }`). */
export type QaapRemoteCommandErrorCode = 'device_offline' | 'device_outdated' | 'stale_epoch' | 'not_found' | 'busy';

/** Answer of `remote-authorize`: the device that may be controlled, at this epoch. */
export interface QaapRemoteAuthorizeResponse {
    readonly deviceId: string;
    readonly epoch: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Pure helpers and validators
// ---------------------------------------------------------------------------------------------------------------

/** True when remote control is on: the handoff is on and {@link QAAP_REMOTE_CONTROL_FLAG_ENV} is not a false value. */
export function isQaapRemoteControlEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return isQaapCloudHandoffEnabled(env) && !/^(0|false|off|no)$/i.test(env[QAAP_REMOTE_CONTROL_FLAG_ENV]?.trim() ?? '');
}

/** A follow-up message: a string of 1 to {@link QAAP_REMOTE_MESSAGE_MAX_CHARS} characters after trimming. The text itself is not changed. */
export function isQaapRemoteMessageText(text: unknown): text is string {
    if (typeof text !== 'string') {
        return false;
    }
    const length = text.trim().length;
    return length >= 1 && length <= QAAP_REMOTE_MESSAGE_MAX_CHARS;
}

/** UTF-8 bytes of the JSON body of a `remote-command` request for a message. */
export function qaapRemoteCommandBodyBytes(commandId: string, message: string): number {
    return new TextEncoder().encode(JSON.stringify({ commandId, kind: 'message', message })).length;
}

/**
 * The status a conversation shows on the phone: while the computer runs its task (the cloud copy is the view of a task
 * moved there), the status is `streaming`. Any other value is returned as it is.
 */
export function applyQaapRemoteLiveStatus<T extends { readonly status: string; readonly handoff?: QaapConversationHandoffState }>(value: T): T {
    if (value.handoff?.state === 'local' && value.handoff.movedToDevice && value.handoff.live?.running) {
        return { ...value, status: 'streaming' } as T;
    }
    return value;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && !!value && !Array.isArray(value);
const isNonNegativeInteger = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const REVISION_PATTERN = /^[0-9a-f]{8}$/;
const COMMAND_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isLiveQueuedMessage = (value: unknown): value is QaapRemoteLiveQueuedMessage => isRecord(value)
    && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 200
    && (value.clientMessageId === undefined || (typeof value.clientMessageId === 'string' && value.clientMessageId.length <= 200))
    && typeof value.content === 'string'
    && Number.isFinite(value.createdAt);

/** A live state as the computer sends it (every optional field checked when present). */
export function isQaapRemoteLiveState(value: unknown): value is QaapRemoteLiveState {
    if (!isRecord(value)) {
        return false;
    }
    if (typeof value.running !== 'boolean' || typeof value.title !== 'string' || !Number.isFinite(value.updatedAt)) {
        return false;
    }
    if (value.waiting !== undefined && typeof value.waiting !== 'boolean') {
        return false;
    }
    if (value.turnStartedAt !== undefined && !Number.isFinite(value.turnStartedAt)) {
        return false;
    }
    if (value.activityLabel !== undefined && (typeof value.activityLabel !== 'string' || value.activityLabel.length > QAAP_REMOTE_LIVE_ACTIVITY_LABEL_MAX)) {
        return false;
    }
    if (value.queuedCount !== undefined && !isNonNegativeInteger(value.queuedCount)) {
        return false;
    }
    if (value.queued !== undefined && (!Array.isArray(value.queued) || value.queued.length > QAAP_REMOTE_LIVE_QUEUED_MAX || !value.queued.every(isLiveQueuedMessage))) {
        return false;
    }
    return value.off === undefined || typeof value.off === 'boolean';
}

/** A message as the computer sends it: the fields every message has (the tenant keeps its own field list). */
const isLiveMessage = (value: unknown): value is QaapHandoffMessageDocument => isRecord(value)
    && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 128
    && (value.role === 'user' || value.role === 'agent')
    && typeof value.content === 'string'
    && Number.isFinite(value.createdAt);

/** A live push header as the computer sends it. Sizes are checked by the reader against {@link QAAP_REMOTE_LIVE_MAX_BYTES}. */
export function isQaapRemoteLiveHeader(value: unknown): value is QaapRemoteLiveHeader {
    if (!isRecord(value) || !isNonNegativeInteger(value.epoch) || !isNonNegativeInteger(value.seq)) {
        return false;
    }
    if (!Array.isArray(value.order) || value.order.length > QAAP_REMOTE_LIVE_ORDER_MAX) {
        return false;
    }
    const orderValid = value.order.every(entry => Array.isArray(entry) && entry.length === 2
        && typeof entry[0] === 'string' && entry[0].length > 0 && entry[0].length <= 128
        && typeof entry[1] === 'string' && REVISION_PATTERN.test(entry[1]));
    if (!orderValid || !Array.isArray(value.messages) || !value.messages.every(isLiveMessage)) {
        return false;
    }
    return isQaapRemoteLiveState(value.state);
}

/** A command as the control plane hands it to the computer. */
export function isQaapRemoteCommand(value: unknown): value is QaapRemoteCommand {
    if (!isRecord(value)) {
        return false;
    }
    if (typeof value.id !== 'string' || value.id.length === 0 || value.id.length > 64) {
        return false;
    }
    if (!isNonNegativeInteger(value.seq) || !isNonNegativeInteger(value.epoch)) {
        return false;
    }
    if (typeof value.conversationId !== 'string' || !REMOTE_CONVERSATION_ID.test(value.conversationId)) {
        return false;
    }
    if (!isNonNegativeInteger(value.expiresInMs) || value.expiresInMs > QAAP_REMOTE_COMMAND_LIFE_MS) {
        return false;
    }
    if (value.kind === 'stop') {
        return value.message === undefined;
    }
    return value.kind === 'message' && isQaapRemoteMessageText(value.message);
}

/** The phone's body of `remote-command`. A `message` carries a valid text; `stop` and `watch` carry none. */
export function isQaapRemoteCommandRequest(value: unknown): value is QaapRemoteCommandRequest {
    if (!isRecord(value) || typeof value.commandId !== 'string' || !COMMAND_ID_PATTERN.test(value.commandId)) {
        return false;
    }
    if (value.kind === 'message') {
        return isQaapRemoteMessageText(value.message);
    }
    return (value.kind === 'stop' || value.kind === 'watch') && value.message === undefined;
}

const RESULT_OUTCOMES: readonly unknown[] = ['accepted', 'stopped', 'refused'];
/** Every refusal reason of {@link QaapRemoteRefusalReason}, for validators that read a reason of unknown type. */
export const REFUSAL_REASONS: readonly unknown[] = ['declined', 'not_here', 'stale_epoch', 'moving', 'expired', 'not_controllable', 'rate_limited', 'failed'];

/** The computer's `device-results` body: 1 to {@link QAAP_REMOTE_RESULTS_MAX} results with known outcomes and reasons. */
export function isQaapRemoteDeviceResultsRequest(value: unknown): value is QaapRemoteDeviceResultsRequest {
    if (!isRecord(value) || !Array.isArray(value.results) || value.results.length < 1 || value.results.length > QAAP_REMOTE_RESULTS_MAX) {
        return false;
    }
    return value.results.every(result => isRecord(result)
        && typeof result.id === 'string' && result.id.length > 0 && result.id.length <= 64
        && RESULT_OUTCOMES.includes(result.outcome)
        && (result.reason === undefined || REFUSAL_REASONS.includes(result.reason)));
}
