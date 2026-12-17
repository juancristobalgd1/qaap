// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isQaapPreviewUrlFromAnotherBackend, parseQaapPreviewUrlIdentity, type QaapDevPreviewProbeResponse } from '@theia/qaap-shared-core/lib/common/qaap-dev-preview';
import type { QaapBootstrapPhase } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-types';
import { extractDevPreviewPortFromUrl } from '@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    conversationEverRequestedDevPreview,
    conversationHasActiveDevServerRun,
    findTranscriptPreviewUrlFromConversation,
} from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';

export interface ComposerPreviewRuntime {
    readonly projectId: string;
    readonly projectCwd?: string;
    readonly bootstrapRoot?: string;
    readonly dependenciesInstalled: boolean;
    readonly phase: QaapBootstrapPhase;
    readonly previewUrl?: string;
    /**
     * Previews that exist although the Run flow (bootstrap) never reached `running` — most notably a
     * dev server the agent started from its own shell. In precedence order: the URL the transcript
     * already adopted for this project, then the one the conversation announced
     * (`http://localhost:5173` → `/qaap-dev/5173/`). Only ever shown after a backend probe verified it.
     */
    readonly fallbackPreviewUrls?: readonly string[];
}

/** First retry after a failed composer preview probe; doubles per consecutive failure. */
export const COMPOSER_PREVIEW_PROBE_BACKOFF_BASE_MS = 2_000;
/** Ceiling for the failed-probe backoff. */
export const COMPOSER_PREVIEW_PROBE_BACKOFF_MAX_MS = 30_000;

/** Delay before re-probing after `failures` consecutive not-ready answers (2 s → 4 s → … → 30 s). */
export function composerPreviewProbeBackoffMs(failures: number): number {
    const exponent = Math.max(0, failures - 1);
    return Math.min(COMPOSER_PREVIEW_PROBE_BACKOFF_BASE_MS * 2 ** exponent, COMPOSER_PREVIEW_PROBE_BACKOFF_MAX_MS);
}

/**
 * A preview is actually coming up (or claimed to be up) for this project: the Run flow is starting
 * or running, a preview request is in flight, or the agent is mid-turn (it may start a dev server
 * from its own shell). Only then does an unverified candidate keep a periodic probe; otherwise a
 * historical URL (e.g. `localhost:5173` announced in an old turn) is verified once per event and the
 * composer stops polling `/qaap-dev/api/probe/<port>`.
 */
export function isComposerPreviewStartupActive(
    runtime: Pick<ComposerPreviewRuntime, 'phase'>,
    options: { readonly previewRequestActive?: boolean; readonly agentWorking?: boolean } = {},
): boolean {
    return runtime.phase === 'starting'
        || runtime.phase === 'running'
        || options.previewRequestActive === true
        || options.agentWorking === true;
}

/**
 * This project's own Run is still coming up: installing, starting, or `running` while the composer
 * has not yet verified that the URL answers (a first Next/Vite compile can take minutes). The
 * starting chip follows this instead of only the explicit Run request, which ends with the agent
 * turn and left the user without any sign of progress while the server was still compiling.
 */
export function isComposerPreviewBootingForProject(
    runtime: Pick<ComposerPreviewRuntime, 'phase' | 'projectCwd' | 'bootstrapRoot'>
        & Partial<Pick<ComposerPreviewRuntime, 'dependenciesInstalled' | 'previewUrl'>>,
    previewVerified: boolean,
): boolean {
    if (!runtime.projectCwd || !runtime.bootstrapRoot
        || normalizePath(runtime.projectCwd) !== normalizePath(runtime.bootstrapRoot)) {
        return false;
    }
    if (runtime.phase === 'installing' || runtime.phase === 'starting') {
        return true;
    }
    if (runtime.phase === 'running' && !previewVerified) {
        // Never trap the chip in "Starting preview…" when dependenciesInstalled is explicitly false
        // (resolveComposerPreviewCandidate skips runtime.previewUrl, so it could never verify).
        return runtime.dependenciesInstalled !== false;
    }
    return false;
}

/** What the composer must probe to verify a preview URL: a process identity or a legacy port. */
export interface ComposerPreviewTarget {
    readonly previewId?: string;
    readonly port?: number;
}

function normalizePath(value: string): string {
    return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * Identity or port carried by a preview URL. Identity URLs (`/qaap-preview/<id>/`) have NO port —
 * treating "no port" as "not previewable" silently disabled the whole Open-preview pill for
 * identity-proxied apps. Isolated-origin URLs (`https://<hostLabel>.<baseDomain>/`) are identity
 * URLs too: the host label is probed as the preview id (the backend accepts it as an alias).
 */
export function resolveComposerPreviewTarget(url: string | undefined, origin?: string): ComposerPreviewTarget | undefined {
    if (!url) {
        return undefined;
    }
    const base = origin ?? (typeof window !== 'undefined' ? window.location.origin : undefined);
    const identity = parseQaapPreviewUrlIdentity(url, base);
    if (identity?.previewId) {
        return { previewId: identity.previewId };
    }
    const port = extractDevPreviewPortFromUrl(url);
    return port !== undefined ? { port } : undefined;
}

function sameComposerPreviewTarget(a: ComposerPreviewTarget | undefined, b: ComposerPreviewTarget | undefined): boolean {
    if (!a || !b) {
        return false;
    }
    if (a.previewId !== undefined || b.previewId !== undefined) {
        return a.previewId !== undefined && a.previewId === b.previewId;
    }
    return a.port !== undefined && a.port === b.port;
}

/**
 * The preview to health-check for this project: the Run flow's URL when it belongs to this project
 * and is running, otherwise the first previewable {@link ComposerPreviewRuntime.fallbackPreviewUrls}.
 */
export function resolveComposerPreviewCandidate(runtime: ComposerPreviewRuntime, origin?: string): string | undefined {
    if (runtime.dependenciesInstalled && runtime.phase === 'running' && runtime.previewUrl
        && runtime.projectCwd && runtime.bootstrapRoot
        && normalizePath(runtime.projectCwd) === normalizePath(runtime.bootstrapRoot)
        && resolveComposerPreviewTarget(runtime.previewUrl, origin) !== undefined) {
        return runtime.previewUrl;
    }
    if ((runtime.phase === 'run-failed' || runtime.phase === 'install-failed')
        && runtime.projectCwd && runtime.bootstrapRoot
        && normalizePath(runtime.projectCwd) === normalizePath(runtime.bootstrapRoot)) {
        // This project's own Run just failed: a URL adopted or announced before it is stale, and
        // offering it shows "View Preview" for an app that is not up.
        return undefined;
    }
    for (const fallback of runtime.fallbackPreviewUrls ?? []) {
        if (fallback && resolveComposerPreviewTarget(fallback, origin) !== undefined) {
            return fallback;
        }
    }
    return undefined;
}

/**
 * Keeps rendering synchronous while requiring a recent successful backend probe.
 * `verifiedCandidate` is the candidate that probe was made for: probing a legacy port answers with
 * the canonical identity URL of the claim bound to it, which is still a verification of that port.
 */
export function resolveVerifiedComposerPreviewUrl(
    runtime: ComposerPreviewRuntime,
    verifiedUrl: string | undefined,
    origin?: string,
    verifiedCandidate?: string,
): string | undefined {
    const candidate = resolveComposerPreviewCandidate(runtime, origin);
    if (!candidate || !verifiedUrl) {
        return undefined;
    }
    if (verifiedCandidate !== undefined && verifiedCandidate === candidate) {
        return verifiedUrl;
    }
    const candidateTarget = resolveComposerPreviewTarget(candidate, origin);
    const verifiedTarget = resolveComposerPreviewTarget(verifiedUrl, origin);
    if (!sameComposerPreviewTarget(candidateTarget, verifiedTarget)) {
        return undefined;
    }
    return verifiedUrl;
}

/**
 * Preview URLs a conversation itself vouches for (see {@link ComposerPreviewRuntime.fallbackPreviewUrls}).
 * `adoptedProjectPreviewUrl` is only trusted when the conversation is about running the app, so a
 * stale URL from an older session never resurrects the pill in an unrelated conversation.
 */
export function resolveComposerFallbackPreviewUrls(
    conv: QaapAgentConversationDTO | undefined,
    adoptedProjectPreviewUrl: string | undefined,
    origin?: string,
): string[] {
    if (!composerConversationInvolvesPreview(conv, origin)) {
        return [];
    }
    const urls: string[] = [];
    // A preview URL another Qaap backend issued (shared ~/.qaap) is never offered or verified here.
    if (adoptedProjectPreviewUrl && !(origin && isQaapPreviewUrlFromAnotherBackend(adoptedProjectPreviewUrl, origin))) {
        urls.push(adoptedProjectPreviewUrl);
    }
    const announced = conv ? findTranscriptPreviewUrlFromConversation(conv, origin) : undefined;
    if (announced && !urls.includes(announced)) {
        urls.push(announced);
    }
    return urls;
}

/**
 * True when this conversation asked to run/preview the app, is running a dev server, or announced a
 * local dev URL. Such a conversation shows its verified preview even when the agent edited nothing.
 */
export function composerConversationInvolvesPreview(conv: QaapAgentConversationDTO | undefined, origin?: string): boolean {
    if (!conv) {
        return false;
    }
    return conversationEverRequestedDevPreview(conv)
        || conversationHasActiveDevServerRun(conv)
        || findTranscriptPreviewUrlFromConversation(conv, origin) !== undefined;
}

/**
 * Re-resolves the active project before and after the backend probe. This prevents a click queued
 * during a project switch from opening another project's server or a URL that just went stale.
 */
export async function openCurrentComposerPreview(
    expectedProjectId: string,
    resolveRuntime: () => ComposerPreviewRuntime | undefined,
    probe: (target: ComposerPreviewTarget) => Promise<QaapDevPreviewProbeResponse>,
    open: (previewUrl: string) => Promise<boolean>,
    origin?: string,
    lookupCurrent?: () => Promise<{ readonly previewUrl?: string } | undefined>,
): Promise<boolean> {
    const before = resolveRuntime();
    if (!before || before.projectId !== expectedProjectId) {
        return false;
    }
    // The section's live claim wins over the saved target: a saved identity may name a rotated host
    // label whose probe fails although the preview is up. Only a ready live claim is opened here; any
    // other answer keeps the saved-target flow below.
    const live = await lookupCurrent?.().catch(() => undefined);
    const liveUrl = live?.previewUrl?.trim();
    const liveTarget = liveUrl ? resolveComposerPreviewTarget(liveUrl, origin) : undefined;
    if (liveUrl && liveTarget) {
        const liveResult = await probe(liveTarget).catch(() => undefined);
        if (liveResult?.ready && resolveRuntime()?.projectId === expectedProjectId) {
            return open(liveResult.previewUrl || liveUrl);
        }
    }
    const candidate = resolveComposerPreviewCandidate(before, origin);
    const target = resolveComposerPreviewTarget(candidate, origin);
    if (!candidate || !target) {
        return false;
    }
    const result = await probe(target);
    if (!result.ready) {
        return false;
    }
    // Note: probing a legacy port legitimately answers with the canonical IDENTITY URL of the
    // record bound to that port — the backend scopes the response to the requested target and to
    // the caller's ownership, so the returned URL is authoritative, not a mismatch.
    const after = resolveRuntime();
    const afterTarget = resolveComposerPreviewTarget(resolveComposerPreviewCandidate(after ?? before, origin), origin);
    const resultTarget = resolveComposerPreviewTarget(result.previewUrl, origin);
    if (!after || after.projectId !== expectedProjectId
        || !(sameComposerPreviewTarget(afterTarget, target) || sameComposerPreviewTarget(afterTarget, resultTarget))) {
        return false;
    }
    return open(result.previewUrl);
}

/** Inputs for the composer preview chips: whether a start is in flight and whether the probe verified a live URL. */
export interface ComposerPreviewChipInput {
    /** A run/start request is in flight: the server has not answered yet. */
    readonly previewStarting: boolean;
    /** The composer probe verified that the preview URL answers (server responding). */
    readonly previewVerified: boolean;
    /** An agent turn is in progress in this conversation ("Working" / streaming). */
    readonly agentWorking?: boolean;
    /** When the current agent turn was first observed working (ms epoch). */
    readonly agentWorkingSince?: number;
    /** When the probe last verified the preview URL (ms epoch). */
    readonly verifiedAt?: number;
    /**
     * Without a turn in progress: only a verification taken at/after this time counts (set after a
     * cancelled or failed turn, whose earlier verification may name a server that died with it).
     */
    readonly requireVerifiedAfter?: number;
}

/** Which preview chip the composer may show. "View Preview" only for a verified, settled preview. */
export interface ComposerPreviewChipVisibility {
    readonly showStarting: boolean;
    readonly showViewPreview: boolean;
}

/**
 * While a preview boots only the starting state is shown. While an agent turn is in progress,
 * "View Preview" needs a verification taken AFTER that turn began: a verification from an earlier
 * run (an old server still answering) must not offer the preview. Without a turn in progress the
 * verified state alone decides.
 */
export function resolveComposerPreviewChipVisibility(input: ComposerPreviewChipInput): ComposerPreviewChipVisibility {
    if (input.previewStarting) {
        return { showStarting: true, showViewPreview: false };
    }
    if (!input.previewVerified) {
        return { showStarting: false, showViewPreview: false };
    }
    if (input.agentWorking) {
        const fresh = input.agentWorkingSince !== undefined
            && input.verifiedAt !== undefined
            && input.verifiedAt >= input.agentWorkingSince;
        return { showStarting: false, showViewPreview: fresh };
    }
    if (input.requireVerifiedAfter !== undefined) {
        const fresh = input.verifiedAt !== undefined && input.verifiedAt >= input.requireVerifiedAfter;
        return { showStarting: false, showViewPreview: fresh };
    }
    return { showStarting: false, showViewPreview: true };
}
