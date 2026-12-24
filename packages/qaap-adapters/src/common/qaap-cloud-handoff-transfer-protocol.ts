// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Desktop ↔ cloud handoff, steps 2 and 3 (`doc/qaap-cloud-handoff.md`): moving a conversation and its working tree
 * between the desktop app and the user's Qaaq cloud tenant, at turn boundaries, for repositories with a GitHub remote.
 *
 * The unit of a handoff is (1) a git snapshot of the working tree (a bundle of the commits the remote does not have,
 * plus one snapshot commit of the uncommitted changes), (2) the conversation document with the SAME id, and (3) a
 * lease with an epoch, so only one side owns (may write) the conversation at a time.
 */

import { QAAP_HANDOFF_API_PATH } from './qaap-cloud-handoff-protocol';
import { QAAP_HANDOFF_DEVICE_RESULTS_PATH, type QaapRemoteCommand, type QaapRemoteLiveView, type QaapRemoteWatch } from './qaap-remote-control-protocol';

/** `POST`, framed body ({@link QAAP_HANDOFF_FRAMING_CONTENT_TYPE}: {@link QaapHandoffImportHeader} + bundle) → {@link QaapHandoffImportResponse}. */
export const QAAP_HANDOFF_CONVERSATIONS_PATH = `${QAAP_HANDOFF_API_PATH}/conversations`;
export const QAAP_HANDOFF_IMPORT_PATH = `${QAAP_HANDOFF_CONVERSATIONS_PATH}/import`;
/** `POST /:id/export` JSON {@link QaapHandoffExportRequest} → framed {@link QaapHandoffExportHeader} + return bundle. */
export const qaapHandoffExportPath = (conversationId: string): string => `${QAAP_HANDOFF_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/export`;
/** `GET /:id/lease` → {@link QaapHandoffLease}. */
export const qaapHandoffLeasePath = (conversationId: string): string => `${QAAP_HANDOFF_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/lease`;
/**
 * `POST /:id/heartbeat` JSON {@link QaapHandoffHeartbeatRequest} → {@link QaapHandoffLease}, or 409 `stale_epoch`.
 */
export const qaapHandoffHeartbeatPath = (conversationId: string): string => `${QAAP_HANDOFF_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/heartbeat`;
/**
 * `POST`, framed body like import ({@link QaapHandoffMirrorHeader} + bundle) → {@link QaapHandoffMirrorResponse}. Stores a
 * snapshot WITHOUT taking the lease (`doc/qaap-auto-cloud-handoff.md`).
 */
export const QAAP_HANDOFF_MIRROR_PATH = `${QAAP_HANDOFF_CONVERSATIONS_PATH}/mirror`;
/** `POST /:id/activate` JSON {@link QaapHandoffActivateRequest} → {@link QaapHandoffActivateResponse}, or 409 `stale_epoch`. */
export const qaapHandoffActivatePath = (conversationId: string): string => `${QAAP_HANDOFF_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/activate`;

/**
 * Move to a device (`doc/qaap-move-to-device-handoff.md`). `GET ?wait=N` (link token, answered by the control plane): the
 * desktop's long poll, which is also its presence → {@link QaapHandoffDeviceRequestsResponse}.
 */
export const QAAP_HANDOFF_DEVICE_REQUESTS_PATH = `${QAAP_HANDOFF_API_PATH}/device-requests`;
/** `POST` JSON feedback from a linked desktop (link token): stored under the link's login, see `qaap-feedback-protocol.ts`. */
export const QAAP_HANDOFF_FEEDBACK_PATH = `${QAAP_HANDOFF_API_PATH}/feedback`;
/** Longest long poll the cloud honours. */
export const QAAP_HANDOFF_DEVICE_POLL_MAX_WAIT_SECONDS = 25;
/** The desktop has this long to pull and acknowledge a request before the cloud restores the conversation. */
export const QAAP_HANDOFF_DEVICE_REQUEST_TTL_MS = 2 * 60_000;
/** `POST /:id/send-to-device` JSON {@link QaapHandoffSendToDeviceRequest} (browser session of the owner) → {@link QaapHandoffSendToDeviceResponse}. */
export const qaapHandoffSendToDevicePath = (conversationId: string): string => `${QAAP_HANDOFF_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/send-to-device`;
/** `POST /:id/pull` JSON `{ requestId }` (link token) → framed {@link QaapHandoffPullHeader} + bundle: a conversation born in the cloud. */
export const qaapHandoffPullPath = (conversationId: string): string => `${QAAP_HANDOFF_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/pull`;
/** `POST /:id/device-claim` JSON `{ requestId }` (link token): "still working on it", extends the request's deadline for the family. */
export const qaapHandoffDeviceClaimPath = (conversationId: string): string => `${QAAP_HANDOFF_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/device-claim`;
/** `POST /:id/device-ack` JSON {@link QaapHandoffDeviceAckRequest} (link token) → {@link QaapHandoffLease}. */
export const qaapHandoffDeviceAckPath = (conversationId: string): string => `${QAAP_HANDOFF_CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}/device-ack`;

/** A conversation id as it may appear in a handoff route (UUIDs and the store's own ids). */
export const QAAP_HANDOFF_CONVERSATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ID_SEGMENT = '[A-Za-z0-9][A-Za-z0-9_-]{0,127}';

/**
 * The handoff transfer routes, exactly: the only ones (with whoami and unlink) a desktop link token may call, and the
 * only handoff paths the control plane forwards to the token owner's tenant backend.
 */
export const QAAP_HANDOFF_TRANSFER_ROUTES: ReadonlyArray<{ readonly method: string; readonly path: RegExp }> = [
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_IMPORT_PATH}$`) },
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_CONVERSATIONS_PATH}/${ID_SEGMENT}/export$`) },
    { method: 'GET', path: new RegExp(`^${QAAP_HANDOFF_CONVERSATIONS_PATH}/${ID_SEGMENT}/lease$`) },
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_CONVERSATIONS_PATH}/${ID_SEGMENT}/heartbeat$`) },
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_MIRROR_PATH}$`) },
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_CONVERSATIONS_PATH}/${ID_SEGMENT}/activate$`) },
    { method: 'GET', path: new RegExp(`^${QAAP_HANDOFF_DEVICE_REQUESTS_PATH}$`) },
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_CONVERSATIONS_PATH}/${ID_SEGMENT}/pull$`) },
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_CONVERSATIONS_PATH}/${ID_SEGMENT}/device-ack$`) },
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_CONVERSATIONS_PATH}/${ID_SEGMENT}/device-claim$`) },
    // Remote control: the computer's live view and its answers. `remote-command` and `remote-authorize` are never here.
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_CONVERSATIONS_PATH}/${ID_SEGMENT}/device-live$`) },
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_DEVICE_RESULTS_PATH}$`) },
    // Feedback from the desktop app: the cloud stores it under the link's login (never a tenant).
    { method: 'POST', path: new RegExp(`^${QAAP_HANDOFF_FEEDBACK_PATH}$`) },
];

/** True for a method + path (query ignored) that is one of {@link QAAP_HANDOFF_TRANSFER_ROUTES}. */
export function isQaapHandoffTransferRoute(method: string | undefined, url: string | undefined): boolean {
    const verb = (method ?? '').toUpperCase();
    // Lower-cased: Express matches routes case-insensitively, so every check must too.
    const pathname = (url ?? '').split('?', 1)[0].toLowerCase();
    return QAAP_HANDOFF_TRANSFER_ROUTES.some(route => route.method === verb && route.path.test(pathname));
}

/** True for the feedback path (query ignored): it carries its own JSON body limit, not the link side's 4 kB. */
export function isQaapHandoffFeedbackPath(url: string | undefined): boolean {
    return (url ?? '').split('?', 1)[0].toLowerCase() === QAAP_HANDOFF_FEEDBACK_PATH;
}

/** True for any path under {@link QAAP_HANDOFF_CONVERSATIONS_PATH} (served by the conversation side, not the link side). */
export function isQaapHandoffConversationsPath(url: string | undefined): boolean {
    const pathname = (url ?? '').split('?', 1)[0].toLowerCase();
    return pathname === QAAP_HANDOFF_CONVERSATIONS_PATH || pathname.startsWith(`${QAAP_HANDOFF_CONVERSATIONS_PATH}/`);
}

// ---------------------------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------------------------

/** A changed file above this size is left out of the snapshot (reported in {@link QaapHandoffManifest.skipped}). */
export const QAAP_HANDOFF_MAX_FILE_BYTES = 5 * 1024 * 1024;
/** A bundle above this size is refused (`bundle_too_large`). */
export const QAAP_HANDOFF_MAX_BUNDLE_BYTES = 100 * 1024 * 1024;
/** The JSON header of a framed body (manifest + conversation document). */
export const QAAP_HANDOFF_MAX_HEADER_BYTES = 16 * 1024 * 1024;
/** Whole framed request/response body accepted by the control plane and the tenant. */
export const QAAP_HANDOFF_MAX_BODY_BYTES = QAAP_HANDOFF_MAX_BUNDLE_BYTES + QAAP_HANDOFF_MAX_HEADER_BYTES + 8;
/** How long a cloud tenant keeps a returned handoff worktree, its refs and its export (idempotent re-export). */
export const QAAP_HANDOFF_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------------------------------------------
// Framing: `QHO1` + uint32 big-endian header length + UTF-8 JSON header + raw git bundle bytes (to the end).
// ---------------------------------------------------------------------------------------------------------------

export const QAAP_HANDOFF_FRAMING_CONTENT_TYPE = 'application/x-qaap-handoff';
export const QAAP_HANDOFF_FRAMING_MAGIC = 'QHO1';
/** Bytes before the JSON header: the magic and the header length. */
export const QAAP_HANDOFF_FRAMING_PREFIX_BYTES = 8;

// ---------------------------------------------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------------------------------------------

/** Where a conversation lives. `moving` / `returning`: in transit; neither side accepts new turns. */
export type QaapConversationHandoffLocation = 'local' | 'moving' | 'cloud' | 'returning';

/** Optional `handoff` field of a conversation (absent for conversations that never moved). */
export interface QaapConversationHandoffState {
    readonly state: QaapConversationHandoffLocation;
    /** Lease generation: bumped on every move, so a request carrying an older epoch is fenced off (`stale_epoch`). */
    readonly epoch: number;
    /** Snapshot commit S the cloud copy started from (both sides keep it under `refs/qaap/handoff/<id>/`). */
    readonly baseSha?: string;
    /** Desktop only: HEAD when the conversation moved (S's parent), to tell whether the local tree moved on since. */
    readonly headSha?: string;
    /** Last snapshot uploaded or returned. */
    readonly uploadedSha?: string;
    readonly lastSyncAt?: number;
    /** Idempotency key of the import that created this lease. */
    readonly clientRequestId?: string;
    /** Cloud only: messages the import brought, so the export returns only what the cloud added. */
    readonly importedMessageCount?: number;
    /** Cloud only: when the lease went back to the desktop (worktree and refs are kept {@link QAAP_HANDOFF_RETENTION_MS}). */
    readonly returnedAt?: number;
    /** Cloud only: idempotency key of the export that returned the lease (a lost answer can be fetched again). */
    readonly exportRequestId?: string;
    /** Last heartbeat of the owner. */
    readonly heartbeatAt?: number;
    /**
     * Desktop only: when the current move or return started (`moving` / `returning`), so an interrupted transfer can be
     * told apart from one the cloud may still be processing.
     */
    readonly transitStartedAt?: number;
    /** Cloud only: when the sweeper removed the returned worktree and refs ({@link QAAP_HANDOFF_RETENTION_MS} after return). */
    readonly sweptAt?: number;
    /**
     * Cloud only: snapshot commit of the mirror the desktop last uploaded (`doc/qaap-auto-cloud-handoff.md`). A mirror is a
     * cloud copy with `state: 'local'` and `mirrorAt` set: read-only, hidden from the sidebar, promoted by activate or by
     * the lease expiring. Cleared when it is promoted.
     */
    readonly mirrorSha?: string;
    /** Cloud only: a turn was running in this conversation when the last mirror was taken (promotion continues it). */
    readonly mirrorRunning?: boolean;
    /** Cloud only: the linked desktop this conversation came from (import or mirror); moving it to ANOTHER desktop is a pull. */
    readonly originDeviceId?: string;
    /** Cloud only: when the last mirror landed (marks the copy as a mirror, see {@link isQaapHandoffMirror}). */
    readonly mirrorAt?: number;
    /** Cloud only: the owner is armed until then (epoch ms); past it the cloud may promote the mirror. Absent: disarmed. */
    readonly armedUntil?: number;
    /**
     * Cloud only: when the owner explicitly disarmed the mirror (`armed: false`). A mirror disarmed this way is never
     * promoted, not even by a late `activate`; arming again clears it.
     */
    readonly disarmedAt?: number;
    /** Cloud only: a move to a desktop was requested from the phone and waits for it (read-only meanwhile). */
    readonly pendingDevice?: QaapHandoffPendingDevice;
    /** Cloud only: the desktop did not take the conversation in time (the phone shows it once). */
    /** `declined`: the computer answered that it does not accept remote tasks (its switch is off). */
    readonly deviceFailure?: { readonly at: number; readonly deviceId: string; readonly reason: 'timeout' | 'error' | 'declined' };
    /**
     * Desktop only: the conversation was pulled from the cloud but the cloud has not confirmed it yet. It is read-only until
     * it does (a late or failed acknowledgement must never leave it writable on both sides).
     */
    readonly arriving?: {
        readonly requestId: string;
        readonly since: number;
        /**
         * The arrival starts a new task: its first message stays in the copy, marked here, until the turn is really posted
         * (then it is taken off and posted once). A restart finds the marker and starts the turn, or shows the message.
         */
        readonly firstTurn?: { readonly messageId: string };
    };
    /** Desktop only: when this conversation arrived from the cloud at the user's request (a toast says so once). */
    readonly movedHereAt?: number;
    /** Cloud only: the conversation moved to this desktop from the phone. */
    readonly movedToDevice?: { readonly deviceId: string; readonly at: number };
    /** Both sides: this lease moved automatically (not by a manual "Move to cloud"), and why. */
    readonly auto?: QaapHandoffAutoMarker;
    /** Cloud only: the live view of a task the phone started on the computer (`device-live`, see `qaap-remote-control-protocol.ts`). */
    readonly live?: QaapRemoteLiveView;
}

/** A move to a desktop that is waiting for the desktop to pull it. */
export interface QaapHandoffPendingDevice {
    readonly deviceId: string;
    readonly requestId: string;
    readonly requestedAt: number;
    /** `return`: the desktop has a local copy (bring back); `pull`: born in the cloud, the desktop creates it. */
    readonly kind: 'return' | 'pull';
    /** A turn was cancelled in the cloud: the desktop continues it with a message. */
    readonly continuation: boolean;
    /** The cloud had no lease for it (born here): a failed move puts it back as it was. */
    readonly cloudBorn?: boolean;
    /** The whole family moves together; every member carries the root's id. */
    readonly rootConversationId: string;
    /** The desktop said it is still working on the request: the 2 minute window counts from here. */
    readonly claimedAt?: number;
    /**
     * "Run in <computer>" for a new task: the conversation's only message is its first turn, which the desktop runs with
     * that message (instead of the continuation message). An older desktop ignores it and simply continues.
     */
    readonly firstTurn?: boolean;
}

/** Why and when an automatic handoff happened. */
export interface QaapHandoffAutoMarker {
    readonly reason: 'suspend' | 'heartbeat_lost';
    readonly at: number;
    /**
     * Desktop only: snapshot of the local tree taken at suspend (kept under `refs/qaap/handoff/<id>/suspended`). When the
     * tree is still exactly that when the work comes back, the cloud result replaces the edits made after the last mirror.
     */
    readonly suspendedSha?: string;
}

/** A cloud copy that is only a mirror of a conversation still owned by the desktop (never writable or listed on the cloud). */
export function isQaapHandoffMirror(handoff: Pick<QaapConversationHandoffState, 'state' | 'mirrorAt'> | undefined): boolean {
    return handoff?.state === 'local' && typeof handoff.mirrorAt === 'number';
}

/**
 * A mirror the phone must not see. A mirror of a task that was moved to the computer from the phone (`movedToDevice`) is
 * still shown: the phone keeps the task it started there.
 */
export function isQaapHandoffHiddenMirror(handoff: Pick<QaapConversationHandoffState, 'state' | 'mirrorAt' | 'movedToDevice'> | undefined): boolean {
    return isQaapHandoffMirror(handoff) && !handoff?.movedToDevice;
}

/** Heartbeat TTL bounds (`armed` heartbeats), clamped on the cloud. */
export const QAAP_HANDOFF_MIN_ARMED_TTL_MS = 30_000;
export const QAAP_HANDOFF_MAX_ARMED_TTL_MS = 180_000;
export const QAAP_HANDOFF_DEFAULT_ARMED_TTL_MS = 60_000;

/** Body of `POST …/:id/heartbeat`. */
export interface QaapHandoffHeartbeatRequest {
    readonly epoch: number;
    /** `true`: arm the mirror (the cloud may take over once `ttlMs` passes without a new heartbeat). `false`: disarm it. */
    readonly armed?: boolean;
    /** Armed lease length; clamped to {@link QAAP_HANDOFF_MIN_ARMED_TTL_MS}…{@link QAAP_HANDOFF_MAX_ARMED_TTL_MS}. */
    readonly ttlMs?: number;
}

/** Header of `POST …/conversations/mirror`: same shape as the import header; `epoch` is the desktop's CURRENT epoch. */
export type QaapHandoffMirrorHeader = Omit<QaapHandoffImportHeader, 'start'>;

export interface QaapHandoffMirrorResponse {
    readonly conversationId: string;
    /** The mirror's lease: `state: 'local'`, the epoch it was uploaded at. */
    readonly lease: QaapHandoffLease;
    /** The mirror was a replay of an earlier one with the same `clientRequestId`. */
    readonly replayed?: boolean;
}

/** Body of `POST …/:id/activate`. */
export interface QaapHandoffActivateRequest {
    readonly clientRequestId: string;
    /** The desktop's epoch the mirror was uploaded at; the cloud lease becomes `epoch + 1`. */
    readonly epoch: number;
}

export interface QaapHandoffActivateResponse {
    readonly conversationId: string;
    readonly lease: QaapHandoffLease;
    readonly cloudPath: string;
    /** The mirror had already been promoted at this epoch (by an earlier activate or by the lease expiring). */
    readonly replayed?: boolean;
    /** The continuation turn was started. */
    readonly started?: boolean;
}

/** Which side this process is, for {@link isQaapConversationHandoffWritableHere}. */
export type QaapHandoffSide = 'local' | 'cloud';

/** A conversation may take new turns on this side only while it never moved or its lease says it lives here. */
export function isQaapConversationHandoffWritableHere(handoff: QaapConversationHandoffState | undefined, side: QaapHandoffSide): boolean {
    return !handoff || (handoff.state === side && !handoff.pendingDevice && !handoff.arriving);
}

export interface QaapHandoffManifest {
    /** `github:owner/repo` of the remote the base commit exists on. */
    readonly repoIdentity: string;
    /** Local branch (`undefined` on a detached HEAD). */
    readonly branch?: string;
    readonly headSha: string;
    /** Newest ancestor of HEAD known to exist on the remote: the bundle's prerequisite. */
    readonly baseSha: string;
    /** Remote branch the base was taken from, so a receiver missing it knows what to fetch. */
    readonly baseRef: string;
    /** Snapshot commit S: parent HEAD, tree = the working tree minus the deny-list and the oversized files. */
    readonly snapshotSha: string;
    /** Changed paths left out by the deny-list (secrets). */
    readonly excluded: readonly string[];
    /** Changed paths left out because they exceed {@link QAAP_HANDOFF_MAX_FILE_BYTES}. */
    readonly skipped: readonly string[];
    /** Paths whose content differs between HEAD and S. */
    readonly changedFiles: number;
    /** Bundle size. */
    readonly bytes: number;
}

/** Header of `POST …/conversations/import`. */
export interface QaapHandoffImportHeader {
    readonly clientRequestId: string;
    /** Epoch the desktop proposes for the cloud lease (its own epoch + 1). */
    readonly epoch: number;
    readonly manifest: QaapHandoffManifest;
    /** The conversation document, same id (sanitized on the cloud side). */
    readonly conversation: QaapHandoffConversationDocument;
    /** Where the conversation ran on the desktop, for the agent's context note. */
    readonly localPath?: string;
    /** Start a turn right after the import with this message. */
    readonly start?: { readonly message: string };
}

/**
 * The part of a conversation that travels. Messages are kept as-is (the cloud strips local task ids and run flags);
 * everything machine-local (checkpoints, worktree, tasks, pull request watches) stays behind.
 */
export interface QaapHandoffConversationDocument {
    readonly id: string;
    readonly title: string;
    readonly agentId: string;
    readonly agentModel?: unknown;
    readonly createdAt: number;
    readonly messages: readonly QaapHandoffMessageDocument[];
    readonly pendingUserMessages?: readonly unknown[];
    readonly contextCompaction?: unknown;
    readonly interactionModeId?: string;
    readonly effort?: string;
    readonly approvalPolicyId?: string;
    readonly toolApprovalRules?: unknown;
    readonly autoApprove?: boolean;
    readonly contextWindowSize?: number;
    /** A turn was running when this snapshot was taken (a mirror of a family member that only travels as history says no). */
    readonly running?: boolean;
    /** Task family: the conversation this one was fanned out from (`doc/qaap-move-to-device-handoff.md`). */
    readonly parentConversationId?: string;
}

export interface QaapHandoffMessageDocument {
    readonly id: string;
    readonly role: 'user' | 'agent';
    readonly content: string;
    readonly createdAt: number;
    readonly [key: string]: unknown;
}

export interface QaapHandoffImportResponse {
    readonly conversationId: string;
    readonly lease: QaapHandoffLease;
    /** The cloud worktree the conversation now runs in. */
    readonly cloudPath: string;
    /** The import was a replay of an earlier one with the same `clientRequestId`. */
    readonly replayed?: boolean;
    /** A turn was started (`start`). */
    readonly started?: boolean;
}

/** Body of `POST …/:id/export`. */
export interface QaapHandoffExportRequest {
    readonly clientRequestId: string;
    /** The lease epoch the desktop believes the cloud holds. */
    readonly epoch: number;
    /** The snapshot the desktop still has (`refs/qaap/handoff/<id>/out`): the return bundle is built against it. */
    readonly haveSha: string;
    /** Cancel a running turn instead of answering 409 `busy`. */
    readonly force?: boolean;
}

/** Header of the framed export answer; the return bundle follows it. */
export interface QaapHandoffExportHeader {
    readonly lease: QaapHandoffLease;
    readonly returnManifest: QaapHandoffReturnManifest;
    readonly delta: QaapHandoffConversationDelta;
    readonly replayed?: boolean;
}

export interface QaapHandoffReturnManifest {
    /** The snapshot the return bundle is built against (the desktop's S). */
    readonly haveSha: string;
    /** Return snapshot C: parent = the cloud worktree's HEAD, tree = its working tree. */
    readonly snapshotSha: string;
    /** The cloud worktree's HEAD (C's parent): equal to S's parent unless the cloud committed. */
    readonly headSha: string;
    readonly excluded: readonly string[];
    readonly skipped: readonly string[];
    readonly changedFiles: number;
    readonly bytes: number;
}

/** What the cloud added or changed since the import. */
export interface QaapHandoffConversationDelta {
    readonly messages: readonly QaapHandoffMessageDocument[];
    readonly title: string;
    readonly agentId: string;
    readonly agentModel?: unknown;
    readonly pendingUserMessages?: readonly unknown[];
    readonly contextCompaction?: unknown;
    readonly updatedAt: number;
}

export interface QaapHandoffLease {
    readonly conversationId: string;
    readonly state: QaapConversationHandoffLocation;
    readonly epoch: number;
    readonly baseSha?: string;
    /** A turn is running in the cloud. */
    readonly busy: boolean;
    readonly heartbeatAt?: number;
    /** The cloud copy is a mirror (never promoted); see {@link isQaapHandoffMirror}. */
    readonly mirror?: boolean;
    /** Mirror armed until then (epoch ms). */
    readonly armedUntil?: number;
    /** The lease moved automatically. */
    readonly auto?: QaapHandoffAutoMarker;
}

/** Body of `POST …/:id/send-to-device`. */
export interface QaapHandoffSendToDeviceRequest {
    readonly deviceId: string;
    /** A new task started on the computer: its first message, appended to the (empty) conversation without starting a turn. */
    readonly start?: { readonly message: string };
}

/**
 * Largest JSON body of the send-to-device request (control plane and tenant), in UTF-8 bytes. The backends' global JSON
 * parser stops at 100 KB, so the limit stays under it. It bounds the first message of a task started on a computer
 * (`start.message` of {@link QaapHandoffSendToDeviceRequest}), which carries the composed outbound text, context included:
 * the phone checks it before anything is created, and the tenant checks it again.
 */
export const QAAP_HANDOFF_SEND_TO_DEVICE_MAX_BODY_BYTES = 90_000;
/** UTF-8 bytes of the JSON body a send-to-device request carries for this device and first message. */
export const qaapHandoffSendToDeviceBodyBytes = (deviceId: string, message: string): number =>
    new TextEncoder().encode(JSON.stringify({ deviceId, start: { message } })).length;

/** One conversation the desktop has to take; the cloud lists them on its long poll. */
export interface QaapHandoffDeviceRequest {
    readonly requestId: string;
    readonly conversationId: string;
    /** The family root (equal to `conversationId` for the root itself). Root first in the list. */
    readonly rootConversationId: string;
    readonly kind: QaapHandoffPendingDevice['kind'];
    readonly continuation: boolean;
    readonly requestedAt: number;
    /** The desktop runs the conversation's own first message (see {@link QaapHandoffPendingDevice.firstTurn}). */
    readonly firstTurn?: boolean;
}

export interface QaapHandoffDeviceRequestsResponse {
    readonly requests: readonly QaapHandoffDeviceRequest[];
    /** `1` when the control plane supports remote control (answer to `remote=1`); absent from an older control plane. */
    readonly remote?: 1;
    /** Remote commands for this computer, in `seq` order (only with `remote: 1`). */
    readonly commands?: readonly QaapRemoteCommand[];
    /** Conversations the phone is watching on this computer (only with `remote: 1`). */
    readonly watch?: readonly QaapRemoteWatch[];
}

export interface QaapHandoffSendToDeviceResponse {
    readonly ok: true;
    readonly deviceName: string;
    /** Conversations that will move (the whole family). */
    readonly conversationIds: readonly string[];
}

/** Header of the framed answer of `POST …/:id/pull`: what a conversation born in the cloud needs on the desktop. */
export interface QaapHandoffPullHeader extends Omit<QaapHandoffImportHeader, 'start' | 'clientRequestId'> {
    readonly requestId: string;
    readonly kind: 'pull';
    readonly continuation: boolean;
    /** The conversation's own id of the family root and the parent link are in `conversation.parentConversationId`. */
    readonly rootConversationId: string;
}

/** Body of `POST …/:id/device-ack`: the desktop took the conversation (`ok`) or could not (`error`). */
export interface QaapHandoffDeviceAckRequest {
    readonly requestId: string;
    readonly ok: boolean;
    readonly error?: string;
    /** `declined`: the computer does not accept remote tasks (its switch is off); the cloud restores the conversation. */
    readonly declined?: boolean;
}

/** Error codes of the transfer routes (`{ error, message? }`). */
export type QaapHandoffErrorCode =
    | 'no_remote_base'
    /** The repository has no git remote at all: it must be connected to GitHub first (pushing cannot help). */
    | 'no_remote'
    | 'secrets_in_unpushed_commits'
    | 'snapshot_failed'
    | 'not_github_remote'
    | 'bundle_too_large'
    | 'bundle_invalid'
    | 'stale_epoch'
    | 'busy'
    | 'not_found'
    | 'cloud_sign_in_required'
    /** The cloud needs a paid plan; the desktop app alone does not. */
    | 'plan_required'
    | 'repository_unavailable'
    | 'already_in_cloud'
    | 'not_owner'
    | 'bad_request'
    | 'not_linked'
    | 'cloud_unreachable'
    | 'conflict'
    /** Move to a device: no such linked device, or it is not online right now. */
    | 'device_offline'
    | 'device_not_found'
    /** A family member cannot move: nothing moved (the message names it). */
    | 'family_ineligible'
    /** Remote control: the computer is linked but cannot take a remote command (it runs an older Qaaq). */
    | 'device_outdated'
    /** The cloud's work cannot travel back (a committed file above the per-file cap, or too much in total); the lease stays in the cloud. */
    | 'return_too_large'
    /** Desktop only: the answer was lost (connection dropped, gateway error); the cloud may have done it. Retrying replays the same request. */
    | 'transfer_interrupted';

export interface QaapHandoffErrorResponse {
    readonly error: QaapHandoffErrorCode;
    readonly message?: string;
    /** The paths a refusal is about (`secrets_in_unpushed_commits`, `bundle_too_large`, `return_too_large`). */
    readonly paths?: readonly string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Desktop backend ↔ Electron main bridge (the link token never leaves the main process).
// ---------------------------------------------------------------------------------------------------------------

/** Global the main process installs when the backend runs in-process (`--no-cluster`). */
export const QAAP_CLOUD_HANDOFF_IN_PROCESS_BRIDGE = '__qaapCloudHandoffMainBridge';

/** A transfer request the desktop backend asks the main process to send with the link token. */
export interface QaapCloudHandoffBridgeRequest {
    readonly method: 'GET' | 'POST';
    /** One of {@link QAAP_HANDOFF_TRANSFER_ROUTES}; anything else is refused by the main process. */
    readonly path: string;
    readonly contentType?: string;
    /** File holding the request body, inside the bridge's exchange directory. */
    readonly bodyFile?: string;
    readonly timeoutMs?: number;
}

export interface QaapCloudHandoffBridgeResponse {
    readonly status: number;
    readonly contentType?: string;
    /** File holding the response body (the backend deletes it), inside the bridge's exchange directory. */
    readonly bodyFile?: string;
    /** The main process refused or failed before an HTTP answer: `not_linked`, `cloud_unreachable`, `bad_request`. */
    readonly error?: QaapHandoffErrorCode;
}

/** Power events the Electron main process forwards to the desktop backend (`doc/qaap-auto-cloud-handoff.md`). `lock-screen` is never one. */
export type QaapCloudHandoffPowerEvent = 'suspend' | 'resume' | 'unlock-screen';

export const QAAP_CLOUD_HANDOFF_POWER_EVENTS: readonly QaapCloudHandoffPowerEvent[] = ['suspend', 'resume', 'unlock-screen'];

/**
 * What the cheap `status` request answers: read from the token vault, no network. `unknown: true` means there is no
 * definite answer (the main process did not answer in time, its channel failed, or the token could not be read right now,
 * e.g. while macOS asks for keychain permission): not usable now, but not known to be unlinked either. `linked` is `false`
 * then, so callers that need a link do not transfer.
 */
export interface QaapCloudHandoffBridgeStatus {
    readonly linked: boolean;
    readonly unknown?: true;
}

/**
 * IPC envelope over the forked backend's channel (`process.send` / `child.on('message')`).
 *
 * - `request` / `response`: a transfer, backend → main → backend.
 * - `power`: main → backend notification (`event`).
 * - `status` / `status-response`: the backend asks whether this desktop is linked (`id` correlates).
 * - `busy`: backend → main, a mirror or bring-back transfer started (`busy: true`) or ended; main keeps the system awake meanwhile.
 * - `agent-turns`: backend → main, how many local agent turns are running now (`running`). Independent of the cloud
 *   handoff flag: it feeds "Caffeinate while agents are running" and "Restart automatically on update".
 */
export interface QaapCloudHandoffBridgeMessage {
    readonly qaapCloudHandoff: 'request' | 'response' | 'power' | 'status' | 'status-response' | 'busy' | 'agent-turns';
    readonly id: string;
    readonly request?: QaapCloudHandoffBridgeRequest;
    readonly response?: QaapCloudHandoffBridgeResponse;
    readonly event?: QaapCloudHandoffPowerEvent;
    readonly status?: QaapCloudHandoffBridgeStatus;
    readonly busy?: boolean;
    readonly running?: number;
}

const BRIDGE_MESSAGE_KINDS: readonly string[] = ['request', 'response', 'power', 'status', 'status-response', 'busy', 'agent-turns'];

export function isQaapCloudHandoffBridgeMessage(value: unknown): value is QaapCloudHandoffBridgeMessage {
    const message = value as Partial<QaapCloudHandoffBridgeMessage> | undefined;
    return !!message && typeof message === 'object'
        && typeof message.qaapCloudHandoff === 'string' && BRIDGE_MESSAGE_KINDS.includes(message.qaapCloudHandoff)
        && typeof message.id === 'string';
}

/**
 * Global the main process and an in-process backend (`--no-cluster`) share for the main → backend and the cheap
 * backend → main calls: a registry of power listeners and the status / busy hooks the main process installs.
 */
export const QAAP_CLOUD_HANDOFF_IN_PROCESS_CONTROL = '__qaapCloudHandoffControl';

export interface QaapCloudHandoffInProcessControl {
    readonly powerListeners: Set<(event: QaapCloudHandoffPowerEvent) => void>;
    status?: () => QaapCloudHandoffBridgeStatus;
    setBusy?: (busy: boolean) => void;
    setAgentTurns?: (running: number) => void;
}

/** The shared control object (created on first use). */
export function qaapCloudHandoffInProcessControl(target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): QaapCloudHandoffInProcessControl {
    return (target[QAAP_CLOUD_HANDOFF_IN_PROCESS_CONTROL] ??= { powerListeners: new Set() }) as QaapCloudHandoffInProcessControl;
}

/** Directory name (under the OS temp dir) where request and response bodies cross between the two processes. */
export const QAAP_CLOUD_HANDOFF_EXCHANGE_DIR_NAME = 'qaap-cloud-handoff';

// ---------------------------------------------------------------------------------------------------------------
// Desktop backend endpoints for the frontend (desktop runtime only; UI comes in step 4).
// ---------------------------------------------------------------------------------------------------------------

export const QAAP_LOCAL_HANDOFF_API_PATH = '/qaap/api/cloud-handoff';
/** `GET` → {@link QaapAutoHandoffSettings}; `PUT` `{ enabled }` → {@link QaapAutoHandoffSettings} (`doc/qaap-auto-cloud-handoff.md`). */
export const QAAP_LOCAL_AUTO_HANDOFF_SETTINGS_PATH = `${QAAP_LOCAL_HANDOFF_API_PATH}/auto-settings`;

/** The desktop's opt-in for moving running tasks to the cloud when the computer sleeps. */
export interface QaapAutoHandoffSettings {
    readonly enabled: boolean;
    /**
     * Whether this computer takes tasks the user starts on another device ("Accept tasks from my other devices", default on).
     * Optional so an older desktop's answer still reads; absent means on.
     */
    readonly acceptRemoteTasks?: boolean;
}

/** `POST` `{ start?: { message } }` → {@link QaapLocalHandoffResult}. */
export const qaapLocalHandoffMovePath = (conversationId: string): string => `${QAAP_LOCAL_HANDOFF_API_PATH}/conversations/${encodeURIComponent(conversationId)}/move-to-cloud`;
/** `POST` `{ force?: boolean }` → {@link QaapLocalHandoffResult}. */
export const qaapLocalHandoffBringBackPath = (conversationId: string): string => `${QAAP_LOCAL_HANDOFF_API_PATH}/conversations/${encodeURIComponent(conversationId)}/bring-back`;
/** `GET` → {@link QaapHandoffLease} of the cloud copy. */
export const qaapLocalHandoffLeasePath = (conversationId: string): string => `${QAAP_LOCAL_HANDOFF_API_PATH}/conversations/${encodeURIComponent(conversationId)}/lease`;

/** `POST` `{}` → {@link QaapLocalHandoffPreview}: what a move would upload, without uploading (or recording) anything. */
export const qaapLocalHandoffPreviewPath = (conversationId: string): string => `${QAAP_LOCAL_HANDOFF_API_PATH}/conversations/${encodeURIComponent(conversationId)}/preview`;

/** Dry run of a move (the confirmation dialog): the same snapshot and checks as a real move, nothing sent. */
export interface QaapLocalHandoffPreview {
    readonly ok: true;
    /** `github:owner/repo`. */
    readonly repoIdentity: string;
    readonly branch?: string;
    /** Changed paths (tracked and untracked) that travel as uncommitted changes. */
    readonly changedFiles: number;
    /** Commits on this branch that are not on the GitHub remote yet (they travel too). */
    readonly unpushedCommits: number;
    /** Size of what would be uploaded: the changed files and the unpushed commits, uncompressed. */
    readonly bytes: number;
    /** Changed paths left out because they look like secrets (`.env`, keys, credentials). */
    readonly excluded: readonly string[];
    /** Changed paths left out because they are over the per-file cap. */
    readonly skipped: readonly string[];
    /** Paths left out at the user's request ("Move without these files"): not in the cloud copy. */
    readonly omitted?: readonly string[];
    /** With `omitted`: the unpushed commits arrive in the cloud as uncommitted changes (their history stays here). */
    readonly commitsAsChanges?: boolean;
}

export type QaapLocalHandoffResult =
    | { readonly ok: true; readonly state: QaapConversationHandoffLocation; readonly epoch: number; readonly manifest?: QaapHandoffManifest;
        readonly applied?: 'fast-forward' | 'conflict'; readonly worktreePath?: string; readonly cloudPath?: string }
    | { readonly ok: false; readonly error: QaapHandoffErrorCode; readonly message?: string };
