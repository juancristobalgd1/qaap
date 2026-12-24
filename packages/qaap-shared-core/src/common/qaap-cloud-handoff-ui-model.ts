// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapHandoffDeviceSummary } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import type { QaapConversationHandoffLocation, QaapConversationHandoffState, QaapHandoffAutoMarker } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';

/**
 * Desktop ↔ cloud handoff UI state (`doc/qaap-cloud-handoff.md`, step 4): what the Work Hub shows for one conversation,
 * from its lease and from a transfer this window has in flight.
 */
export interface QaapCloudHandoffUiState {
    readonly phase: QaapConversationHandoffLocation;
    /**
     * A move or return of this window is running (spinner, actions disabled). `false` with `moving` / `returning`: a
     * lease left by an interrupted transfer, which the user retries.
     */
    readonly inFlight: boolean;
    /**
     * Web/mobile cloud view only: the desktop app brought this conversation back, so the cloud copy
     * is read-only until the desktop moves it back to the cloud.
     */
    readonly returnedToDesktop?: boolean;
    /** Web/phone only: a "Move to <device>" waits for its desktop; the conversation is still in the cloud (read-only meanwhile). */
    readonly movingToDevice?: { readonly deviceId: string; readonly deviceName?: string };
    /** The conversation moved on its own (the computer slept, `doc/qaap-auto-cloud-handoff.md`): it comes back by itself. */
    readonly auto?: QaapHandoffAutoMarker;
}

/** The lease of a conversation as the frontend sees it (summary or document). */
export interface QaapCloudHandoffLeaseView {
    readonly state: QaapConversationHandoffLocation;
    readonly auto?: QaapHandoffAutoMarker;
    /** Cloud copy: a move to a desktop was requested and waits for it (`doc/qaap-move-to-device-handoff.md`). */
    readonly pendingDevice?: Pick<NonNullable<QaapConversationHandoffState['pendingDevice']>, 'deviceId' | 'requestedAt'>;
    readonly deviceFailure?: NonNullable<QaapConversationHandoffState['deviceFailure']>;
    readonly movedToDevice?: NonNullable<QaapConversationHandoffState['movedToDevice']>;
    /** Desktop copy: it arrived from the cloud at the user's request. */
    readonly movedHereAt?: number;
    /** Desktop copy: pulled from the cloud, waiting for the cloud's confirmation (read-only). */
    readonly arriving?: { readonly requestId: string; readonly since: number };
}

export function resolveQaapCloudHandoffUiState(handoff: QaapCloudHandoffLeaseView | undefined,
    inFlight: 'moving' | 'returning' | undefined): QaapCloudHandoffUiState {
    if (inFlight) {
        return { phase: inFlight, inFlight: true };
    }
    if (handoff?.arriving) {
        // Arriving from the cloud: read-only until the cloud confirms.
        return { phase: 'returning', inFlight: true };
    }
    return { phase: handoff?.state ?? 'local', inFlight: false, ...(handoff?.auto ? { auto: handoff.auto } : {}) };
}

/**
 * The line that says an automatic handoff is under way, or `undefined` for a manual one (and for a conversation that is
 * back): "Moved to the cloud when this computer slept" while the desktop waits to learn who owns it, "Finishing in the
 * cloud — comes back automatically" while the cloud works on it.
 */
export function describeQaapAutoHandoff(state: QaapCloudHandoffUiState | undefined): string | undefined {
    if (!state?.auto || state.inFlight) {
        return undefined;
    }
    if (state.phase === 'cloud') {
        return nls.localize('qaap/handoff/auto/finishing', 'Finishing in the cloud — comes back automatically');
    }
    if (state.phase === 'moving') {
        return state.auto.reason === 'suspend'
            ? nls.localize('qaap/handoff/auto/slept', 'Moved to the cloud when this computer slept')
            : nls.localize('qaap/handoff/auto/lost', 'Moved to the cloud when this computer stopped responding');
    }
    return undefined;
}

/**
 * Web/mobile side of a handoff lease: when the cloud copy has `handoff.state === 'local'`, the desktop
 * app brought it back and the cloud copy is read-only until moved back to the cloud.
 */
export function resolveQaapCloudWebHandoffUiState(handoff: QaapCloudHandoffLeaseView | undefined,
    devices?: readonly Pick<QaapMoveToDeviceTarget, 'id' | 'deviceName'>[]): QaapCloudHandoffUiState | undefined {
    if (handoff?.pendingDevice) {
        // The phone asked for it to move to a desktop: read-only until the desktop answers (it is still in the cloud).
        const deviceName = devices?.find(device => device.id === handoff.pendingDevice!.deviceId)?.deviceName;
        return { phase: 'returning', inFlight: true, movingToDevice: { deviceId: handoff.pendingDevice.deviceId, ...(deviceName ? { deviceName } : {}) } };
    }
    if (handoff?.state === 'local') {
        return { phase: 'local', inFlight: false, returnedToDesktop: true };
    }
    return undefined;
}

/** The composer is read-only unless this side currently holds the conversation lease. */
export function isQaapCloudHandoffComposerReadOnly(state: QaapCloudHandoffUiState): boolean {
    return state.phase !== 'local' || !!state.returnedToDesktop;
}

/** "Move to cloud": the conversation lives here and no turn runs. */
export function canOfferQaapMoveToCloud(state: QaapCloudHandoffUiState, status: string | undefined): boolean {
    return state.phase === 'local' && !state.inFlight && status !== 'streaming';
}

/** Why the composer's "Move to cloud" chip renders the way it does. */
export type QaapMoveToCloudChipReason = 'ready' | 'preparing' | 'turn-running';

/** The composer's "Move to cloud" chip: hidden, busy (the click is being prepared), disabled with a reason, or ready. */
export interface QaapMoveToCloudChipView {
    readonly disabled: boolean;
    readonly busy: boolean;
    readonly reason: QaapMoveToCloudChipReason;
}

/**
 * Decides the chip from the conversation's handoff state. `undefined` hides it (the conversation is not here, or a
 * transfer owns the banner). A click being prepared (status check + dry run) shows a busy chip, never a silent one, and a
 * running turn disables it with its reason instead of letting the click fail.
 */
export function resolveQaapMoveToCloudChip(state: QaapCloudHandoffUiState | undefined,
    options: { readonly agentWorking: boolean; readonly preparing: boolean }): QaapMoveToCloudChipView | undefined {
    if (!state || state.phase !== 'local' || state.inFlight || state.returnedToDesktop) {
        return undefined;
    }
    if (options.preparing) {
        return { disabled: true, busy: true, reason: 'preparing' };
    }
    if (!canOfferQaapMoveToCloud(state, options.agentWorking ? 'streaming' : undefined)) {
        return { disabled: true, busy: false, reason: 'turn-running' };
    }
    return { disabled: false, busy: false, reason: 'ready' };
}

/** "Bring back": the conversation is in the cloud, or a return was interrupted (retry). */
export function canOfferQaapBringBack(state: QaapCloudHandoffUiState): boolean {
    return !state.inFlight && (state.phase === 'cloud' || state.phase === 'returning');
}

/** A refused or failed desktop handoff request, as the local routes answer it. */
export interface QaapCloudHandoffFailure {
    readonly code: string;
    readonly message?: string;
    readonly paths?: readonly string[];
    readonly status?: number;
    /** `bundle_too_large` for single files: each oversized path with its size. */
    readonly files?: ReadonlyArray<{ readonly path: string; readonly bytes: number }>;
    /** The per-file cap those files exceed. */
    readonly limitBytes?: number;
}

/** "big/app.dmg (180 MB)" for the large-file messages. */
export function formatQaapCloudHandoffLargeFile(file: { readonly path: string; readonly bytes: number }): string {
    return nls.localize('qaap/handoff/largeFile', '{0} ({1})', file.path, formatQaapCloudHandoffBytes(file.bytes));
}

/**
 * True when a move was refused for single oversized files it can leave out ("Move without these files" / "Ask the
 * agent to remove them"). A move refused for its total size has no files to leave out.
 */
export function isQaapCloudHandoffLargeFilesFailure(failure: QaapCloudHandoffFailure): boolean {
    return failure.code === 'bundle_too_large' && !!failure.files?.length;
}

/**
 * The prompt "Ask the agent to remove them" puts in the composer (not sent): remove the files from this branch's
 * unpushed commits only, never force-push pushed history, keep the user's copies on disk.
 */
export function buildQaapCloudHandoffRemoveLargeFilesPrompt(files: ReadonlyArray<{ readonly path: string; readonly bytes: number }>, limitBytes: number): string {
    return nls.localize('qaap/handoff/largeFiles/agentPrompt',
        'These files are too large to move this conversation to Qaaq cloud (limit {0} per file): {1}. '
        + 'Remove them from the commits on this branch that are not pushed to the remote yet, so the unpushed history no longer contains them. '
        + 'Only rewrite commits that are not on the remote, and never force-push history that is already pushed. '
        + 'Keep the files on disk (for example add them to .gitignore or move them out of the repository); do not delete my copies. '
        + 'Tell me when it is done so I can move the conversation again.',
        formatQaapCloudHandoffBytes(limitBytes), files.map(file => file.path).join(', '));
}

function listPaths(paths: readonly string[] | undefined, fallback: string | undefined): string {
    if (paths?.length) {
        const shown = paths.slice(0, 8).join(', ');
        return paths.length > 8 ? nls.localize('qaap/handoff/pathsAndMore', '{0} and {1} more', shown, String(paths.length - 8)) : shown;
    }
    return fallback ?? '';
}

/**
 * The action a failure toast offers. `push-branch`: the branch is not on its GitHub remote yet, and pushing it is the
 * fix ("Try again" alone could never succeed). `retry`: a transient failure. `none`: the user must change something
 * first (connect a GitHub remote, remove secrets or large files).
 */
export type QaapCloudHandoffFailureAction = 'push-branch' | 'retry' | 'none';

const NO_RETRY_HANDOFF_FAILURES = new Set(['not_github_remote', 'no_remote', 'secrets_in_unpushed_commits', 'bundle_too_large', 'not_found', 'already_in_cloud']);

/** What a failure toast offers for `code` (see {@link QaapCloudHandoffFailureAction}). */
export function resolveQaapCloudHandoffFailureAction(code: string): QaapCloudHandoffFailureAction {
    if (code === 'no_remote_base') {
        return 'push-branch';
    }
    return NO_RETRY_HANDOFF_FAILURES.has(code) ? 'none' : 'retry';
}

/** Why pushing the branch for a move failed (`QaapGitPushBranchErrorCode`), as a sentence with the next step. */
export function describeQaapCloudHandoffPushFailure(code: string, message: string | undefined): string {
    switch (code) {
        case 'auth':
            return nls.localize('qaap/handoff/push/auth',
                'GitHub refused the push: this computer\'s git credentials for the remote are missing or expired. Sign in again (for example with "gh auth login"), then push the branch.');
        case 'non-fast-forward':
            return nls.localize('qaap/handoff/push/nonFastForward',
                'GitHub already has newer commits on this branch. Pull (or rebase onto) the remote branch first, then move the conversation.');
        case 'rejected':
            return nls.localize('qaap/handoff/push/rejected',
                'GitHub rejected the push (for example a protected branch or a server hook): {0}', message || nls.localize('qaap/handoff/push/noDetail', 'no details'));
        case 'detached':
            return nls.localize('qaap/handoff/push/detached', 'This conversation is not on a branch (detached HEAD), so there is nothing to push. Check out a branch first.');
        case 'no-remote':
            return message || nls.localize('qaap/handoff/error/noRemote',
                'This project is not connected to GitHub yet. Add a GitHub repository as its "origin" remote, then move the conversation.');
        default:
            return message
                ? nls.localize('qaap/handoff/push/failed', 'Could not push the branch: {0}', message)
                : nls.localize('qaap/handoff/push/failedRetry', 'Could not push the branch. Try again.');
    }
}

/** The per-file cap when the server did not say (QAAP_HANDOFF_MAX_FILE_BYTES). */
const QAAP_CLOUD_HANDOFF_DEFAULT_FILE_LIMIT_BYTES = 5 * 1024 * 1024;

/** A friendly, localized sentence for a handoff failure (per error code). */
export function describeQaapCloudHandoffFailure(failure: QaapCloudHandoffFailure): string {
    switch (failure.code) {
        case 'no_remote_base':
            return nls.localize('qaap/handoff/error/noRemoteBase',
                'This branch has nothing on GitHub yet. Push it to its GitHub remote first, then move the conversation.');
        case 'not_github_remote':
            return nls.localize('qaap/handoff/error/notGithubRemoteNextStep',
                'Only repositories with a GitHub remote can move to Qaaq cloud. Connect this project to a GitHub repository ("origin" remote), then try again.');
        case 'no_remote':
            return nls.localize('qaap/handoff/error/noRemote',
                'This project is not connected to GitHub yet. Add a GitHub repository as its "origin" remote, then move the conversation.');
        case 'secrets_in_unpushed_commits':
            return nls.localize('qaap/handoff/error/secretsInUnpushedCommits',
                'Commits that are not pushed yet contain secret files: {0}. Remove them from those commits (or push the branch first if they belong in the repository), then try again.',
                listPaths(failure.paths, failure.message));
        case 'bundle_too_large':
            if (failure.files?.length) {
                const limit = formatQaapCloudHandoffBytes(failure.limitBytes ?? QAAP_CLOUD_HANDOFF_DEFAULT_FILE_LIMIT_BYTES);
                const shown = failure.files.slice(0, 5).map(formatQaapCloudHandoffLargeFile).join(', ');
                const more = failure.files.length > 5
                    ? nls.localize('qaap/handoff/pathsAndMore', '{0} and {1} more', shown, String(failure.files.length - 5))
                    : shown;
                return failure.files.length === 1
                    ? nls.localize('qaap/handoff/error/fileOverLimit', '{0} exceeds the {1} per-file limit for moving to Qaaq cloud.', more, limit)
                    : nls.localize('qaap/handoff/error/filesOverLimit', 'These files exceed the {1} per-file limit for moving to Qaaq cloud: {0}.', more, limit);
            }
            return failure.paths?.length
                ? nls.localize('qaap/handoff/error/filesTooLarge', 'These files are too large to move: {0}. Remove them from the unpushed commits, then try again.',
                    listPaths(failure.paths, undefined))
                : nls.localize('qaap/handoff/error/tooLarge', 'The changes are too large to move to the cloud.');
        case 'return_too_large':
            return nls.localize('qaap/handoff/error/returnTooLarge',
                'The work in the cloud is too large to come back: {0}. Remove those files from the cloud commits on qaaq.dev, then bring the conversation back.',
                listPaths(failure.paths, failure.message));
        case 'cloud_sign_in_required':
            return nls.localize('qaap/handoff/error/cloudSignIn', 'Sign in to qaaq.dev with GitHub in your browser, then try again.');
        case 'plan_required':
            return nls.localize('qaap/handoff/error/planRequired', 'Qaaq cloud needs a plan. Choose one on qaaq.dev, then try again. Your work stays on this computer.');
        case 'not_linked':
            return nls.localize('qaap/handoff/error/notLinked', 'Link this computer to your qaaq.dev account first (Settings → Profile → Qaaq cloud account).');
        case 'busy':
            return nls.localize('qaap/handoff/error/busy', 'Wait for the current turn or transfer to finish, then try again.');
        case 'handoff_elsewhere':
            return nls.localize('qaap/handoff/error/elsewhere', 'This conversation is running on the other side. Bring it back to continue here.');
        case 'already_in_cloud':
            return nls.localize('qaap/handoff/error/alreadyInCloud', 'This conversation is already in Qaaq cloud.');
        case 'stale_epoch':
            return nls.localize('qaap/handoff/error/staleEpoch', 'This conversation changed on the other side meanwhile. Try again.');
        case 'transfer_interrupted':
            return nls.localize('qaap/handoff/error/interrupted',
                'The connection to Qaaq cloud dropped before it answered. Try again: the transfer picks up where it stopped.');
        case 'preview_timeout':
            return nls.localize('qaap/handoff/error/previewTimeout',
                'Preparing the move took too long. Check that the project folder is reachable, then try again.');
        case 'status_unavailable':
            return nls.localize('qaap/handoff/error/statusUnavailable',
                'Could not check your Qaaq cloud link. Check your connection and try again.');
        case 'local_backend_unreachable':
            return nls.localize('qaap/handoff/error/localBackendUnreachable',
                'The desktop app could not prepare the move. Try again in a moment.');
        case 'cloud_unreachable':
            return nls.localize('qaap/handoff/error/unreachable', 'Could not reach qaaq.dev. Check your connection and try again.');
        case 'repository_unavailable':
            return nls.localize('qaap/handoff/error/repositoryUnavailable',
                'Qaaq cloud could not open this repository. Check that your GitHub account on qaaq.dev can access it.');
        case 'not_found':
            return nls.localize('qaap/handoff/error/notFound', 'Qaaq cloud does not know this conversation.');
        default:
            return failure.message
                ? nls.localize('qaap/handoff/error/generic', 'The transfer failed: {0}', failure.message)
                : nls.localize('qaap/handoff/error/genericRetry', 'The transfer failed. Try again.');
    }
}

/** `1.2 MB`-style size for the confirmation dialog. */
export function formatQaapCloudHandoffBytes(bytes: number): string {
    if (bytes < 1024) {
        return nls.localize('qaap/handoff/bytes', '{0} B', String(bytes));
    }
    if (bytes < 1024 * 1024) {
        return nls.localize('qaap/handoff/kilobytes', '{0} KB', String(Math.round(bytes / 1024)));
    }
    const megabytes = bytes / 1024 / 1024;
    // "5 MB" for the cap and "180 MB" for a large file; one decimal only where it says something ("1.2 MB").
    return nls.localize('qaap/handoff/megabytes', '{0} MB', megabytes >= 10 || Number.isInteger(megabytes) ? String(Math.round(megabytes)) : megabytes.toFixed(1));
}

/**
 * Where "Open on qaaq.dev" / "Continue on phone" goes: directly to the moved conversation via
 * `?qaap_conversation=<id>` when a conversation id is known, or the cloud's Work Hub root otherwise.
 */
export function resolveQaapCloudOpenUrl(cloudUrl: string, conversationId?: string): string {
    const base = `${cloudUrl.replace(/\/+$/, '')}/`;
    const trimmedId = conversationId?.trim();
    return trimmedId ? `${base}?qaap_conversation=${encodeURIComponent(trimmedId)}` : base;
}

/**
 * The freshest of several copies of one conversation's lease (live update, open document, open summary, mounted copy):
 * the highest `epoch` wins, so a stale copy that still carries `pendingDevice` never overrides the finished move. Equal
 * epochs keep the given order (newest first).
 */
export function pickFreshestQaapHandoffLease<T extends QaapCloudHandoffLeaseView & { readonly epoch?: number }>(
    candidates: readonly (T | undefined)[]): T | undefined {
    const progress = (lease: T): number => Math.max(lease.pendingDevice?.requestedAt ?? 0, lease.deviceFailure?.at ?? 0, lease.movedToDevice?.at ?? 0);
    let best: T | undefined;
    for (const candidate of candidates) {
        if (!candidate) {
            continue;
        }
        const newer = !best || (candidate.epoch ?? 0) > (best.epoch ?? 0)
            // Same epoch (the request, its timeout and its outcome do not move it): the later event wins.
            || ((candidate.epoch ?? 0) === (best.epoch ?? 0) && progress(candidate) > progress(best));
        if (newer) {
            best = candidate;
        }
    }
    return best;
}

/** A linked desktop the phone can move a conversation to. */
export type QaapMoveToDeviceTarget = Pick<QaapHandoffDeviceSummary, 'id' | 'deviceName' | 'online' | 'lastSeenAt'>;

/** The phone's "Move to <device>" pill (`doc/qaap-move-to-device-handoff.md`). */
export interface QaapMoveToDevicePillView {
    /** The most recently seen online desktop. */
    readonly primary: QaapMoveToDeviceTarget;
    /** The other online desktops, for the menu. */
    readonly others: readonly QaapMoveToDeviceTarget[];
    /** A move is waiting for its desktop: the pill reads "Moving to <name>…" and is not clickable. */
    readonly busy: boolean;
}

/**
 * Whether the phone offers "Move to <device>": the conversation runs in the cloud (born there, or moved there earlier;
 * not returned to a desktop, not in transit) and at least one linked desktop is online. A running turn does not hide it
 * (it is stopped in the cloud and continued on the desktop). Nothing is queued for an offline desktop, so none, no pill.
 */
export function resolveQaapMoveToDevicePill(handoff: QaapCloudHandoffLeaseView | undefined, devices: readonly QaapMoveToDeviceTarget[] | undefined): QaapMoveToDevicePillView | undefined {
    if (handoff && handoff.state !== 'cloud') {
        return undefined;
    }
    const online = [...(devices ?? [])].filter(device => device.online).sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
    if (online.length === 0) {
        return undefined;
    }
    const pending = handoff?.pendingDevice;
    if (pending) {
        const target = online.find(device => device.id === pending.deviceId) ?? online[0];
        return { primary: target, others: [], busy: true };
    }
    return { primary: online[0], others: online.slice(1), busy: false };
}
