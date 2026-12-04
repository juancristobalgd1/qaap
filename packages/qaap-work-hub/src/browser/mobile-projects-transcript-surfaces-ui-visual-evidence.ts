// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { MobileProjectsTranscriptSurfacesUiContext } from './mobile-projects-transcript-surfaces-ui-context';
import { normalizePreviewUrlForSameOrigin } from '@theia/qaap-adapters/lib/browser/qaap-preview-url-utils';
import { probeQaapDevPreviewPort, probeQaapIdentityPreview } from '@theia/qaap-shared-core/lib/browser/qaap-dev-preview-client';
import { extractDevPreviewPortFromUrl } from '@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { isQaapIsolatedPreviewHostLabel, parseQaapPreviewUrlIdentity } from '@theia/qaap-shared-core/lib/common/qaap-dev-preview';
import { findQaapVisualVerificationPreviewUrl } from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';

/** A dead evidence link is not probed again for this long (the capture lease rarely revives). */
const VISUAL_EVIDENCE_REPROBE_MS = 15_000;

/** `conversationId|url` → when the last probe ran, so re-renders never stack probes. */
const lastEvidenceProbeAt = new Map<string, number>();
const evidenceProbesInFlight = new Set<string>();

/**
 * Adopts the preview that visual verification just proved renders. The capture already loaded
 * that URL in a headless browser, so making the user wait for a second detection and launch
 * ("Preparing your preview…" / "Starting preview…") while the evidence screenshot is on screen is
 * pure latency. One identity probe confirms the capture lease is still live, then the URL goes
 * through `adoptReadyTranscriptPreview`, which clears the request flags, stages the URL and mounts
 * the Preview tab in the same frame.
 *
 * A bootstrap claim for this project owns the mount (`resolveTranscriptPreviewOpenUrl` rebases every
 * candidate onto it), so the evidence is never adopted while a different claim exists: it would mount
 * that claim's still-starting server. A launch or ready URL that lands while the probe is in flight
 * wins too: the evidence result is discarded instead of switching the user back to the capture.
 *
 * @returns true when the evidence preview was adopted.
 */
export async function adoptVisualEvidencePreviewIfLiveExtracted(
    ctx: MobileProjectsTranscriptSurfacesUiContext,
    project: MobileProjectEntry,
    summary: QaapAgentConversationSummaryDTO,
    conv: QaapAgentConversationDTO | undefined = ctx.host.transcriptLastConv,
): Promise<boolean> {
    if (!conv || conv.id !== summary.id || ctx.host.transcriptPreviewSuppressedByUser) {
        return false;
    }
    const evidenceUrl = findQaapVisualVerificationPreviewUrl(conv.messages);
    if (!evidenceUrl) {
        return false;
    }
    const normalized = normalizePreviewUrlForSameOrigin(evidenceUrl);
    const currentUrl = currentProjectPreviewUrl(ctx, project);
    if (currentUrl && normalizePreviewUrlForSameOrigin(currentUrl) === normalized) {
        return false;
    }
    if (bootstrapClaimOwnsPreview(ctx, project, normalized)) {
        return false;
    }
    const key = `${conv.id}|${normalized}`;
    const lastProbe = lastEvidenceProbeAt.get(key);
    if (evidenceProbesInFlight.has(key) || (lastProbe !== undefined && Date.now() - lastProbe < VISUAL_EVIDENCE_REPROBE_MS)) {
        return false;
    }
    evidenceProbesInFlight.add(key);
    lastEvidenceProbeAt.set(key, Date.now());
    const launchGeneration = ctx.previewLaunchGeneration;
    try {
        const live = await probeVisualEvidencePreview(normalized);
        if (!live
            || ctx.host.transcriptOpenSummaryId !== summary.id
            || ctx.host.transcriptPreviewSuppressedByUser
            || ctx.previewLaunchGeneration !== launchGeneration
            || currentProjectPreviewUrl(ctx, project) !== currentUrl
            || bootstrapClaimOwnsPreview(ctx, project, normalized)) {
            return false;
        }
        ctx.adoptReadyTranscriptPreview(project, summary, normalized);
        ctx.host.transcriptStickyComposerUi?.refreshComposerQuickActions?.();
        ctx.host.transcriptStickyComposerUi?.refreshComposerActivityStack?.();
        ctx.updateTranscriptPreviewLaunchStatus();
        return true;
    } catch {
        return false;
    } finally {
        evidenceProbesInFlight.delete(key);
    }
}

function currentProjectPreviewUrl(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry): string | undefined {
    const latestProject = ctx.host.projects.find(candidate => candidate.id === project.id) ?? project;
    return ctx.host.transcriptOpenProject?.id === project.id
        ? ctx.host.transcriptOpenProject.previewUrl ?? latestProject.previewUrl
        : latestProject.previewUrl;
}

/** True when this project's bootstrap holds a claim on another preview identity than the evidence. */
function bootstrapClaimOwnsPreview(ctx: MobileProjectsTranscriptSurfacesUiContext, project: MobileProjectEntry, evidenceUrl: string): boolean {
    const claimUrl = ctx.host.projectBootstrap?.previewClaimUrl;
    if (!claimUrl || !ctx.bootstrapAppliesToProject(project)) {
        return false;
    }
    const claim = parseQaapPreviewUrlIdentity(claimUrl, window.location.origin);
    const evidence = parseQaapPreviewUrlIdentity(evidenceUrl, window.location.origin);
    return !claim || !evidence || claim.previewId !== evidence.previewId;
}

async function probeVisualEvidencePreview(previewUrl: string): Promise<boolean> {
    const identity = parseQaapPreviewUrlIdentity(previewUrl, window.location.origin);
    if (identity) {
        const probe = await probeQaapIdentityPreview(identity.previewId);
        // A host label is an alias: the backend resolves it and reports the canonical id.
        return probe.ready
            && (!probe.previewId || probe.previewId === identity.previewId || isQaapIsolatedPreviewHostLabel(identity.previewId));
    }
    const port = extractDevPreviewPortFromUrl(previewUrl);
    return port !== undefined && (await probeQaapDevPreviewPort(port)).ready;
}
