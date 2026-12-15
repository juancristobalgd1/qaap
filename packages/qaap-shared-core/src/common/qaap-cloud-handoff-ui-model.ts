// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapConversationHandoffLocation } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';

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
}

/** The lease of a conversation as the frontend sees it (summary or document). */
export interface QaapCloudHandoffLeaseView {
    readonly state: QaapConversationHandoffLocation;
}

export function resolveQaapCloudHandoffUiState(handoff: QaapCloudHandoffLeaseView | undefined,
    inFlight: 'moving' | 'returning' | undefined): QaapCloudHandoffUiState {
    if (inFlight) {
        return { phase: inFlight, inFlight: true };
    }
    return { phase: handoff?.state ?? 'local', inFlight: false };
}

/**
 * Web/mobile side of a handoff lease: when the cloud copy has `handoff.state === 'local'`, the desktop
 * app brought it back and the cloud copy is read-only until moved back to the cloud.
 */
export function resolveQaapCloudWebHandoffUiState(handoff: QaapCloudHandoffLeaseView | undefined): QaapCloudHandoffUiState | undefined {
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
    return nls.localize('qaap/handoff/megabytes', '{0} MB', (bytes / 1024 / 1024).toFixed(1));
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
