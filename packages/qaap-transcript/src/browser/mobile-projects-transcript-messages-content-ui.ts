// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { qaapDirectChildByClass } from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-dom-lookup';
import * as DOMPurify from '@theia/core/shared/dompurify';
import { nls } from '@theia/core/lib/common/nls';
import {
    applyStreamingMarkdownHtmlPatch,
    settleStreamingMarkdownBlocks,
    TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS,
    updateStreamingPlainPreview,
    type StreamingMarkdownHtmlPatch,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-streaming-markdown-view';
import { QaapTranscriptMarkdownWorkerClient } from './qaap-transcript-markdown-worker-client';
import { normalizePreviewUrlForSameOrigin } from '@theia/qaap-adapters/lib/browser/qaap-preview-url-utils';
import { extractDevPreviewPortFromUrl } from '@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap';
import { fetchQaapCurrentDevPreview, probeQaapDevPreviewPort, probeQaapIdentityPreview } from '@theia/qaap-shared-core/lib/browser/qaap-dev-preview-client';
import { resolveCurrentPreviewHref } from '@theia/qaap-shared-core/lib/browser/qaap-preview-current-href';
import {
    isQaapIsolatedPreviewHostLabel,
    parseQaapDevPreviewRequestPath,
    parseQaapIdentityPreviewRequestPath,
    parseQaapIsolatedPreviewUrl,
    type QaapDevPreviewProbeResponse,
} from '@theia/qaap-shared-core/lib/common/qaap-dev-preview';
import { collapseExactRepeatedText } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-stream';
import { prefersReducedMotion } from '@theia/qaap-transcript-overlay/lib/common/qaap-prefers-reduced-motion';
import { nextStreamSmoothFrameMs, nextStreamSmoothRevealLength, STREAM_SMOOTH_FRAME_MS } from '../common/qaap-transcript-stream-smooth';
import {
    hydrateDeferredTranscriptMarkdown,
    registerDeferredTranscriptMarkdown,
    TRANSCRIPT_DEFER_PENDING_ATTR,
    type TranscriptDeferredMarkdownHydrate,
} from './qaap-transcript-row-defer';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectsTranscriptMessagesHost } from './mobile-projects-transcript-messages-ui';
import type { WorkHubTranscriptBridge, WorkHubTranscriptPullRequestRef } from '@theia/qaap-transcript-overlay/lib/browser/work-hub-transcript-bridge';
import {
    decorateTranscriptPullRequestChips,
    readTranscriptPullRequestChip,
    type TranscriptPullRequestRepo,
} from './qaap-transcript-pull-request-chips';
import { decorateTranscriptUserMentions } from './qaap-transcript-user-mentions';
import { enhanceTranscriptMarkdownRichContent } from './qaap-transcript-rich-content-ui';
import { patchTranscriptStreamingTailHtml } from './qaap-transcript-streaming-tail-patch';
import { enhanceTranscriptCaptureDirectives } from './qaap-transcript-capture-pending-ui';
import { textContainsQaapCaptureDirective } from '@theia/qaap-shared-core/lib/common/qaap-visual-verification';
import { isAbsoluteHttpHref, isPlainPrimaryClick, openTranscriptLinkInIntegratedBrowser } from './qaap-transcript-link-opener';

/** Monospace plain-text preview while worker markdown is in flight (short streams stay here). */
export const TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS = 'theia-mod-streaming-plain-text';
/** Frozen/tail markdown from the worker while a long agent turn streams. */
export const TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS = 'theia-mod-streaming-incremental-markdown';
/** Worker HTML plus a live plain-text suffix while the stream outruns the worker. */
export const TRANSCRIPT_STREAMING_HYBRID_CLASS = 'theia-mod-streaming-hybrid';
/** Below this length streaming stays plain text; above it uses worker frozen/tail markdown. */
export const TRANSCRIPT_STREAMING_INCREMENTAL_MIN_CHARS = 480;

/**
 * Inline Markdown should enter the incremental renderer immediately, even for short replies.
 * Keeping the plain-text fast path for prose without syntax preserves the cheap common case,
 * while bold/code/links/lists no longer appear as raw punctuation until the turn settles.
 */
const TRANSCRIPT_INLINE_MARKDOWN_PATTERN = /(?:\*\*|__|~~|`|\[[^\]]+\]\(|(?:^|\n)\s{0,3}#{1,6}\s|(?:^|\n)\s*[-*+]\s|(?:^|\n)\s*\d+[.)]\s)/;

/** Fenced code, GFM-style tables, or inline Markdown need incremental rendering. */
export function transcriptContentNeedsStreamingMarkdown(content: string): boolean {
    return content.length >= TRANSCRIPT_STREAMING_INCREMENTAL_MIN_CHARS
        || /(?:^|\n)\s{0,3}```/.test(content)
        || /(?:^|\n)\|[^\n]+\|/.test(content)
        || TRANSCRIPT_INLINE_MARKDOWN_PATTERN.test(content);
}

const STREAM_STABLE_LENGTH_DATA = 'qaapStreamStableLength';
const STREAM_TOTAL_LENGTH_DATA = 'qaapStreamTotalLength';

/** Cumulative clean streamed text per host, keyed off the DOM element rather than
 *  a `dataset` attribute so writing it every SSE tick doesn't pay for O(N) DOM
 *  attribute serialization on every frame while a long turn streams. */
const transcriptStreamSourceCache = new WeakMap<HTMLElement, string>();

/**
 * Extracts the execution identity from same-origin `/qaap-preview/<id>/` URLs, or the host label of
 * an isolated-origin preview (`https://<hostLabel>.<baseDomain>/`), which the backend accepts as a
 * preview id alias (its responses still report the canonical id).
 */
export function extractTranscriptPreviewId(href: string, publicOrigin: string): string | undefined {
    try {
        const origin = new URL(publicOrigin);
        const parsed = new URL(href.trim(), origin);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return undefined;
        }
        if (parsed.origin === origin.origin) {
            return parseQaapIdentityPreviewRequestPath(parsed.pathname)?.previewId;
        }
        return parseQaapIsolatedPreviewUrl(parsed.toString(), origin.origin)?.hostLabel;
    } catch {
        return undefined;
    }
}

/**
 * Truncates raw or percent-encoded quote/JSON delimiters (`"`, `'`, `%22`, `}`, `>`, `<`) that
 * auto-linkifiers can accidentally swallow when a harness prints JSON tool output containing a URL
 * (for example `{"url":"http://127.0.0.1:3001/","httpStatus":200}`).
 */
function stripTrailingUrlDelimiterJunk(href: string): string {
    const cut = href.search(/(?:["'<>\\{}]|%(?:22|27|3[cCeE]|7[bBdD]))/);
    const clean = cut >= 0 ? href.slice(0, cut) : href;
    return clean.replace(/[,.;:]+$/, '');
}

/** Returns only URLs that Qaap can safely route into the conversation's integrated preview. */
export function normalizeTranscriptPreviewHref(href: string, publicOrigin: string): string | undefined {
    const trimmed = stripTrailingUrlDelimiterJunk(href.trim());
    if (!trimmed) {
        return undefined;
    }
    if (/^\/qaap-dev\/\d{2,5}(?:\/.*)?$/i.test(trimmed)) {
        return new URL(trimmed, publicOrigin).toString();
    }
    if (trimmed.startsWith('/qaap-preview/')) {
        const parsed = new URL(trimmed, publicOrigin);
        return parseQaapIdentityPreviewRequestPath(parsed.pathname) ? parsed.toString() : undefined;
    }
    if (/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?):\d{2,5}(?:\/.*)?$/i.test(trimmed)) {
        return normalizePreviewUrlForSameOrigin(trimmed, publicOrigin);
    }
    try {
        const parsed = new URL(trimmed, publicOrigin);
        const origin = new URL(publicOrigin);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return undefined;
        }
        if (parsed.origin === origin.origin
            && (/^\/qaap-dev\/\d{2,5}(?:\/.*)?$/i.test(parsed.pathname)
                || !!parseQaapIdentityPreviewRequestPath(parsed.pathname))) {
            return parsed.toString();
        }
        if (extractTranscriptPreviewId(parsed.toString(), publicOrigin)) {
            return parsed.toString();
        }
    } catch {
        return undefined;
    }
    return undefined;
}

/**
 * True when a transcript "preview" link is actually the Qaap IDE itself (same origin / same
 * listen port) — e.g. the agent reports `http://localhost:3000` while the user is already
 * there. Those must not go through the workspace preview probe (they always fail closed).
 */
export function isTranscriptPreviewHrefShellSelf(href: string, publicOrigin: string): boolean {
    const trimmed = href.trim();
    if (!trimmed || !publicOrigin) {
        return false;
    }
    try {
        const origin = new URL(publicOrigin);
        const shellPort = Number(origin.port || (origin.protocol === 'https:' ? '443' : '80'));
        if (!Number.isInteger(shellPort) || shellPort <= 0) {
            return false;
        }
        const normalized = normalizeTranscriptPreviewHref(trimmed, publicOrigin) ?? trimmed;
        const parsed = new URL(
            /^(?:https?:)?\/\//i.test(normalized) || normalized.startsWith('/')
                ? normalized
                : `http://${normalized}`,
            origin,
        );
        const isPreviewProxy = !!parseQaapDevPreviewRequestPath(parsed.pathname)
            || !!parseQaapIdentityPreviewRequestPath(parsed.pathname);
        if (parsed.origin === origin.origin && !isPreviewProxy) {
            return true;
        }
        const linkPort = extractDevPreviewPortFromUrl(normalized)
            ?? extractDevPreviewPortFromUrl(trimmed);
        return linkPort === shellPort && !isPreviewProxy;
    } catch {
        return false;
    }
}

/** Per-row token smoothing state: full received text vs. the prefix revealed so far. */
interface TranscriptStreamSmoothEntry {
    target: string;
    revealed: number;
    lastTickAt: number;
    rafHandle: number | undefined;
    /** When the last smoothing render ran, until the next frame reports how long it blocked. */
    renderedAt?: number;
    /** Time between renders, stretched while renders do not fit the budget. */
    frameMs?: number;
}

/** Settled markdown up to this size renders on the main thread (no raw-text first paint). */
const TRANSCRIPT_SYNC_MARKDOWN_MAX_CHARS = 20_000;
/** Historical rows shorter than this are not worth deferring: they render in full at once. */
const TRANSCRIPT_DEFER_MARKDOWN_MIN_CHARS = 2_500;

/** First ~400 chars of a long message, cut at a line break and with code fences kept balanced. */
function transcriptDeferredMarkdownExcerpt(clean: string): string {
    const limit = 400;
    let excerpt = clean.slice(0, limit);
    const lastBreak = excerpt.lastIndexOf('\n');
    if (lastBreak > limit / 2) {
        excerpt = excerpt.slice(0, lastBreak);
    }
    const fences = [...excerpt.matchAll(/^[ \t]*(```|~~~)/gm)];
    if (fences.length % 2 === 1) {
        // Cut before the unclosed fence: half a code block would swallow the rest as code.
        excerpt = excerpt.slice(0, fences[fences.length - 1].index);
    }
    return `${excerpt.trimEnd()}…`;
}

export class MobileProjectsTranscriptMessagesContentUi {
    constructor(
        protected readonly host: MobileProjectsTranscriptMessagesHost,
        protected readonly workHub?: Pick<WorkHubTranscriptBridge, 'openPullRequestInPanel' | 'resolveShellProject'>,
    ) { }

    /** The GitHub repository of the conversation shown, for bare `#n` pull request references. */
    protected resolveTranscriptGithubRepo(): TranscriptPullRequestRepo | undefined {
        const github = (this.host.transcriptOpenProject ?? this.workHub?.resolveShellProject())?.github;
        return github ? { owner: github.owner, name: github.name } : undefined;
    }

    /** Opens a pull request chip: the Work Hub view for that exact PR, else its GitHub page. */
    protected openTranscriptPullRequestChip(ref: WorkHubTranscriptPullRequestRef): void {
        if (this.workHub?.openPullRequestInPanel?.(ref) === true) {
            return;
        }
        window.open(ref.url, '_blank', 'noopener');
    }

    protected previewPublicOrigin(): string {
        return window.location.origin;
    }

    protected probePreviewPort(port: number): Promise<QaapDevPreviewProbeResponse> {
        return probeQaapDevPreviewPort(port);
    }

    protected probePreviewIdentity(previewId: string): Promise<QaapDevPreviewProbeResponse> {
        return probeQaapIdentityPreview(previewId);
    }

    normalizeTranscriptPreviewLink(href: string): string | undefined {
        return normalizeTranscriptPreviewHref(href, this.previewPublicOrigin());
    }

    /** Verified identity URL of the bootstrap's live preview claim, if its process answers. */
    protected async resolveClaimPreviewUrlFallback(): Promise<string | undefined> {
        const bootstrap = this.host.projectBootstrap;
        const claimPreviewId = bootstrap?.previewId;
        const claimUrl = bootstrap?.previewClaimUrl;
        if (!claimPreviewId || !claimUrl) {
            return undefined;
        }
        const probe = await this.probePreviewIdentity(claimPreviewId);
        if (!probe.ready || probe.previewId !== claimPreviewId) {
            return undefined;
        }
        return probe.previewUrl || claimUrl;
    }

    /** Opens a verified preview URL in the project's keyed preview widget, the same call Run app makes. */
    protected async openProjectPreviewWidget(url: string): Promise<void> {
        const bootstrap = this.host.projectBootstrap;
        if (!bootstrap) {
            return;
        }
        try {
            await bootstrap.openPreview(url, true, { skipProbe: true });
        } catch (error) {
            console.warn('[qaap-preview] transcript link could not open the project preview', error);
        }
    }

    /** A link to a preview that is down starts it through the Run app launcher instead of dead-ending. */
    protected async startTranscriptPreviewFromLink(project: MobileProjectEntry, summary: QaapAgentConversationSummaryDTO): Promise<boolean> {
        if (typeof this.host.requestTranscriptPreview !== 'function') {
            return false;
        }
        await this.host.requestTranscriptPreview(project, summary, { revealPreviewTab: true, allowAgentFallback: false });
        return true;
    }

    async openTranscriptPreviewUrlFromLink(
        href: string,
        options?: { readonly preverified?: boolean; readonly alreadyRevealed?: boolean },
    ): Promise<boolean> {
        const summary = this.host.transcriptComposerSummary ?? this.host.transcriptOpenSummary;
        const project = this.host.transcriptOpenProject;
        const publicOrigin = this.previewPublicOrigin();
        if (isTranscriptPreviewHrefShellSelf(href, publicOrigin)) {
            // Agent replies often cite the IDE URL itself ("open http://localhost:3000"). Probing
            // that port as a workspace preview always fails and used to show a scary toast.
            MobileSnackbar.show(
                nls.localize(
                    'qaap/mobileProjects/previewLinkIsShell',
                    'That link is this Qaap window — you are already here.',
                ),
                { duration: 2400 },
            );
            return true;
        }
        const savedPreviewUrl = normalizeTranscriptPreviewHref(href, publicOrigin);
        if (!savedPreviewUrl || !summary || !project) {
            return false;
        }
        let verifiedUrl = savedPreviewUrl;
        if (!options?.preverified) {
            // The saved link may name a rotated host label: open the section's live preview as of this click.
            const conversationId = summary.id;
            const previewUrl = await resolveCurrentPreviewHref(savedPreviewUrl, async () => {
                const current = await fetchQaapCurrentDevPreview([project.id], conversationId);
                return current?.previewUrl
                    ? { previewUrl: normalizeTranscriptPreviewHref(current.previewUrl, publicOrigin) ?? current.previewUrl }
                    : undefined;
            });

            const port = extractDevPreviewPortFromUrl(previewUrl);
            const previewId = extractTranscriptPreviewId(previewUrl, publicOrigin);
            verifiedUrl = previewUrl;
            if (port !== undefined) {
                const probe = await this.probePreviewPort(port);
                if (probe.ready) {
                    verifiedUrl = normalizePreviewUrlForSameOrigin(probe.previewUrl, publicOrigin);
                } else {
                    // The clicked port is stale more often than not: agents quote the framework's
                    // default (5173, 8080) while the allocator ran the server elsewhere, and probes on
                    // unclaimed ports fail closed. The live claim's identity URL is the authoritative
                    // target — resolve through it before giving up.
                    const claimUrl = await this.resolveClaimPreviewUrlFallback();
                    if (!claimUrl) {
                        return this.startTranscriptPreviewFromLink(project, summary);
                    }
                    verifiedUrl = claimUrl;
                }
            } else if (previewId) {
                const probe = await this.probePreviewIdentity(previewId);
                // A host label is an alias: the backend resolves it and reports the canonical id.
                const sameIdentity = probe.previewId === previewId || isQaapIsolatedPreviewHostLabel(previewId);
                if (!probe.ready || !sameIdentity) {
                    const claimUrl = await this.resolveClaimPreviewUrlFallback();
                    if (!claimUrl) {
                        return this.startTranscriptPreviewFromLink(project, summary);
                    }
                    verifiedUrl = claimUrl;
                } else {
                    verifiedUrl = probe.previewUrl;
                }
            }
        }
        this.host.transcriptPreviewSuppressedByUser = false;
        this.host.transcriptPreviewRequestPending = false;
        this.host.transcriptPreviewRequestRunning = false;
        const latestProject = { ...project, previewUrl: verifiedUrl };
        this.host.transcriptOpenProject = latestProject;
        this.host.projects = this.host.projects.map(candidate => candidate.id === latestProject.id
            ? { ...candidate, previewUrl: verifiedUrl }
            : candidate);
        // Session persistence must never block opening the preview drawer.
        void this.host.projectsService.recordProjectPreviewUrl(latestProject, verifiedUrl).catch(() => undefined);

        // The Browser tab must show the project's own preview widget (what Run app opens), not the empty tab.
        await this.openProjectPreviewWidget(verifiedUrl);
        if (!options?.alreadyRevealed) {
            this.host.executionSurfaceTabsUi.selectTranscriptTab('preview', latestProject, summary);
            MobileSnackbar.show(nls.localize('qaap/mobileProjects/previewLinkOpened', 'Preview opened'), { kind: 'success', duration: 1400 });
        }
        return true;
    }

    renderTranscriptMarkdown(host: HTMLElement, content: string, options?: { readonly defer?: boolean; readonly preserveStreamingDom?: boolean }): void {
        const clean = this.cleanTranscriptDisplayText(content).trim();
        if (!clean) {
            QaapTranscriptMarkdownWorkerClient.invalidatePendingResultIfPresent(host);
            host.replaceChildren();
            host.classList.remove('theia-mod-markdown');
            return;
        }
        if (options?.defer) {
            this.renderTranscriptDeferredMarkdownPlaceholder(host, clean);
            return;
        }
        const linked = this.linkifyTranscriptPreviewUrls(clean);
        host.classList.remove(
            TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS,
            TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS,
            TRANSCRIPT_STREAMING_HYBRID_CLASS,
        );
        host.classList.add('theia-mod-markdown');
        if (clean.length <= TRANSCRIPT_SYNC_MARKDOWN_MAX_CHARS) {
            // Settled text of ordinary size parses on the main thread in well under a frame. The
            // worker round trip painted the raw source first (`**`, `#`, backticks) and swapped in
            // the formatted HTML a beat later — visible on every conversation switch.
            QaapTranscriptMarkdownWorkerClient.invalidatePendingResultIfPresent(host);
            this.renderTranscriptMarkdownSync(host, linked);
            return;
        }
        // Only a real stream settlement can keep its own already-visible blocks during
        // the worker round trip. Historical loads and recycled rows retain immediate text.
        if (!options?.preserveStreamingDom) {
            host.textContent = clean;
        }
        QaapTranscriptMarkdownWorkerClient.get().requestParse(
            host,
            linked,
            (target, html, cleanLength) => this.applyTranscriptMarkdownHtml(target, html, cleanLength),
            (target, linkedContent) => this.renderTranscriptMarkdownSync(target, linkedContent),
        );
    }

    /** Main-thread fallback when the markdown worker is unavailable. */
    protected renderTranscriptMarkdownSync(host: HTMLElement, linkedContent: string): void {
        const html = this.host.transcriptMarkdownIt.render(linkedContent);
        const sanitized = DOMPurify.sanitize(html, {
            ALLOW_UNKNOWN_PROTOCOLS: true,
        });
        this.applyTranscriptMarkdownHtml(host, sanitized, linkedContent.length);
    }

    /** Apply sanitized HTML from the worker (or sync fallback) without re-parsing markdown. */
    protected applyTranscriptMarkdownHtml(host: HTMLElement, html: string, cleanLength: number): void {
        host.classList.remove(
            TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS,
            TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS,
            TRANSCRIPT_STREAMING_HYBRID_CLASS,
        );
        host.classList.add('theia-mod-markdown');
        transcriptStreamSourceCache.delete(host);
        const decorate = (container: HTMLElement): void => {
            enhanceTranscriptMarkdownRichContent(container);
            if (html.includes('#') || html.includes('github.com/')) {
                decorateTranscriptPullRequestChips(container, this.resolveTranscriptGithubRepo());
            }
            decorateTranscriptUserMentions(host, container);
        };
        // Capture directives depend on their connected message row (closed/awaiting
        // state and sibling evidence). Comparing against a decorated detached tree
        // loses that context and can reintroduce a stale processing chip. Keep the
        // block reconciliation fast path for ordinary markdown, and mount directive
        // messages before applying their row-aware enhancement.
        if (textContainsQaapCaptureDirective(html)) {
            host.innerHTML = html;
            decorate(host);
        } else {
            settleStreamingMarkdownBlocks(host, html, decorate);
        }
        delete host.dataset[STREAM_STABLE_LENGTH_DATA];
        delete host.dataset[STREAM_TOTAL_LENGTH_DATA];
        host.dataset.transcriptStreamParsedLen = String(cleanLength);
        host.dataset.transcriptStreamParsedAt = String(Date.now());
        this.attachTranscriptMarkdownLinkHandler(host);
    }

    /** Synchronous markdown for short fixed rows (user bubbles) — never leave an empty bubble while the worker loads. */
    renderTranscriptMarkdownImmediate(host: HTMLElement, content: string): void {
        const clean = this.cleanTranscriptDisplayText(content).trim();
        if (!clean) {
            host.replaceChildren();
            host.classList.remove('theia-mod-markdown');
            return;
        }
        host.classList.add('theia-mod-markdown');
        this.renderTranscriptMarkdownSync(host, this.linkifyTranscriptPreviewUrls(clean));
    }

    protected renderTranscriptDeferredMarkdownPlaceholder(host: HTMLElement, clean: string): void {
        this.renderTranscriptDeferredMarkdown(host, clean);
    }

    /**
     * Historical rows: short ones paint in full right away (deferring them only showed raw
     * markdown until an idle callback ran); long ones show a formatted excerpt — never raw
     * source — until they scroll near the viewport and hydrate.
     */
    renderTranscriptDeferredMarkdown(host: HTMLElement, clean: string, streaming?: boolean): void {
        host.classList.add('theia-mod-markdown');
        if (clean.length <= TRANSCRIPT_DEFER_MARKDOWN_MIN_CHARS) {
            this.renderTranscriptMarkdownSync(host, this.linkifyTranscriptPreviewUrls(clean));
            return;
        }
        host.classList.add('theia-mod-deferred-markdown');
        this.renderTranscriptMarkdownSync(host, this.linkifyTranscriptPreviewUrls(transcriptDeferredMarkdownExcerpt(clean)));
        const hydrate: TranscriptDeferredMarkdownHydrate = {
            host,
            content: clean,
            streaming,
        };
        registerDeferredTranscriptMarkdown(hydrate);
    }

    /**
     * Short streams: plain monospace text. Long streams: instant plain preview plus
     * frozen/tail markdown parsed in the markdown worker (main thread only applies HTML).
     * Call {@link settleTranscriptStreamingContent} once the row leaves streaming.
     */
    renderTranscriptStreamingMarkdown(host: HTMLElement, content: string, options?: { readonly defer?: boolean }): void {
        const clean = this.cleanTranscriptDisplayText(content).trim();
        if (options?.defer) {
            this.renderTranscriptDeferredMarkdownPlaceholder(host, clean);
            return;
        }
        if (!clean) {
            this.cancelStreamSmoothing(host);
            this.renderTranscriptStreamingMarkdownNow(host, clean);
            return;
        }
        if (this.shouldBypassStreamSmoothing()) {
            this.cancelStreamSmoothing(host);
            this.renderTranscriptStreamingMarkdownNow(host, clean);
            return;
        }
        const entry = this.streamSmoothEntries.get(host);
        // A rewrite under the already-revealed prefix (same-length correction,
        // reordered paragraphs) must repaint immediately: updating only
        // `entry.target` would never re-render when `revealed` already covers
        // the new length, silently freezing stale text on screen.
        const revealedPrefixChanged = !!entry
            && entry.revealed > 0
            && clean.length >= entry.revealed
            && !clean.startsWith(entry.target.slice(0, entry.revealed));
        if (!entry || clean.length < entry.revealed || revealedPrefixChanged) {
            // First paint of this row (or replaced content): show everything received so far at
            // once — smoothing only paces the deltas that arrive while the row stays mounted.
            this.cancelStreamSmoothing(host);
            this.streamSmoothEntries.set(host, {
                target: clean,
                revealed: clean.length,
                lastTickAt: Date.now(),
                rafHandle: undefined,
            });
            this.renderTranscriptStreamingMarkdownNow(host, clean);
            return;
        }
        entry.target = clean;
        this.ensureStreamSmoothTick(host, entry);
    }

    /** Token smoothing driver: reveal pending stream text at a steady pace via rAF ticks. */
    protected readonly streamSmoothEntries = new WeakMap<HTMLElement, TranscriptStreamSmoothEntry>();

    protected shouldBypassStreamSmoothing(): boolean {
        return typeof window === 'undefined'
            || typeof window.requestAnimationFrame !== 'function'
            || prefersReducedMotion()
            || (typeof document !== 'undefined' && document.hidden);
    }

    protected ensureStreamSmoothTick(host: HTMLElement, entry: TranscriptStreamSmoothEntry): void {
        if (entry.rafHandle !== undefined || entry.revealed >= entry.target.length) {
            return;
        }
        entry.lastTickAt = Date.now();
        // Frames were not being watched while idle, so the last render says nothing about this one.
        entry.renderedAt = undefined;
        entry.rafHandle = window.requestAnimationFrame(() => this.runStreamSmoothTick(host));
    }

    protected runStreamSmoothTick(host: HTMLElement): void {
        const entry = this.streamSmoothEntries.get(host);
        if (!entry) {
            return;
        }
        entry.rafHandle = undefined;
        if (!host.isConnected) {
            this.streamSmoothEntries.delete(host);
            return;
        }
        const now = Date.now();
        const elapsedMs = now - entry.lastTickAt;
        if (entry.renderedAt !== undefined) {
            entry.frameMs = nextStreamSmoothFrameMs(now - entry.renderedAt);
            entry.renderedAt = undefined;
        }
        // Wait for the frame on which the next render is due; the 4ms absorbs display-clock jitter.
        if (elapsedMs < (entry.frameMs ?? STREAM_SMOOTH_FRAME_MS) - 4 && !this.shouldBypassStreamSmoothing()) {
            entry.rafHandle = window.requestAnimationFrame(() => this.runStreamSmoothTick(host));
            return;
        }
        entry.lastTickAt = now;
        if (this.shouldBypassStreamSmoothing()) {
            entry.revealed = entry.target.length;
            this.renderTranscriptStreamingMarkdownNow(host, entry.target);
            return;
        }
        entry.revealed = nextStreamSmoothRevealLength(entry.revealed, entry.target.length, elapsedMs);
        this.renderTranscriptStreamingMarkdownNow(host, entry.target.slice(0, entry.revealed));
        entry.renderedAt = now;
        if (entry.revealed < entry.target.length) {
            entry.rafHandle = window.requestAnimationFrame(() => this.runStreamSmoothTick(host));
        }
    }

    protected cancelStreamSmoothing(host: HTMLElement): void {
        const entry = this.streamSmoothEntries.get(host);
        if (!entry) {
            return;
        }
        if (entry.rafHandle !== undefined && typeof window !== 'undefined') {
            window.cancelAnimationFrame(entry.rafHandle);
        }
        this.streamSmoothEntries.delete(host);
    }

    /** Renders streaming content for the already-revealed prefix (no smoothing). */
    protected renderTranscriptStreamingMarkdownNow(host: HTMLElement, clean: string): void {
        if (!clean) {
            host.replaceChildren();
            host.classList.remove(
                'theia-mod-markdown',
                TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS,
                TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS,
                TRANSCRIPT_STREAMING_HYBRID_CLASS,
            );
            transcriptStreamSourceCache.delete(host);
            delete host.dataset.transcriptStreamParsedLen;
            delete host.dataset.transcriptStreamParsedAt;
            delete host.dataset[STREAM_STABLE_LENGTH_DATA];
            delete host.dataset[STREAM_TOTAL_LENGTH_DATA];
            return;
        }
        if (!transcriptContentNeedsStreamingMarkdown(clean)) {
            host.classList.remove('theia-mod-markdown', TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS);
            host.classList.add(TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS);
            if (textContainsQaapCaptureDirective(clean)) {
                let body = host.querySelector<HTMLElement>('.theia-mobile-agent-transcript-stream-plain-body');
                if (!body) {
                    host.replaceChildren();
                    body = document.createElement('div');
                    body.className = 'theia-mobile-agent-transcript-stream-plain-body';
                    host.append(body);
                }
                body.textContent = clean;
                enhanceTranscriptCaptureDirectives(host);
            } else {
                // Append-only fast path: streaming ticks almost always extend the previous
                // text, so growing the existing text node lets the browser repaint just the
                // appended glyphs instead of tearing down and re-laying-out the whole block
                // (the source of the visible plain-text streaming flicker). Fall back to a
                // full reset whenever the tail diverges or the node shape is unexpected.
                const previous = transcriptStreamSourceCache.get(host);
                const firstChild = host.firstChild;
                if (previous !== undefined
                    && clean.length > previous.length
                    && clean.startsWith(previous)
                    && host.childNodes.length === 1
                    && firstChild instanceof Text) {
                    firstChild.appendData(clean.slice(previous.length));
                } else if (previous !== clean || host.childNodes.length !== 1 || !(firstChild instanceof Text)) {
                    host.replaceChildren();
                    host.textContent = clean;
                }
            }
            transcriptStreamSourceCache.set(host, clean);
            delete host.dataset[STREAM_STABLE_LENGTH_DATA];
            delete host.dataset[STREAM_TOTAL_LENGTH_DATA];
            delete host.dataset.transcriptStreamParsedLen;
            delete host.dataset.transcriptStreamParsedAt;
            return;
        }

        transcriptStreamSourceCache.set(host, clean);
        const linked = this.linkifyTranscriptPreviewUrls(clean);
        const previousStable = Number(host.dataset[STREAM_STABLE_LENGTH_DATA] ?? '-1');
        const previousTotal = Number(host.dataset[STREAM_TOTAL_LENGTH_DATA] ?? '-1');
        const formattedTotal = Math.max(0, previousTotal);

        host.classList.remove(TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS);
        host.classList.add(TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS, TRANSCRIPT_STREAMING_HYBRID_CLASS);
        if (formattedTotal === 0 && !qaapDirectChildByClass(host, TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS)) {
            host.replaceChildren();
        }
        updateStreamingPlainPreview(host, clean, formattedTotal);

        QaapTranscriptMarkdownWorkerClient.get().requestStreamingPatch(
            host,
            linked,
            previousStable,
            previousTotal,
            (target, patch, cleanLength) => this.applyTranscriptStreamingMarkdownHtml(target, patch, cleanLength),
            (target, linkedContent) => this.renderTranscriptMarkdownSync(target, linkedContent),
        );
    }

    protected applyTranscriptStreamingMarkdownHtml(
        host: HTMLElement,
        patch: StreamingMarkdownHtmlPatch,
        cleanLength: number,
    ): void {
        if (!applyStreamingMarkdownHtmlPatch(host, patch, patchTranscriptStreamingTailHtml)) {
            return;
        }
        updateStreamingPlainPreview(host, transcriptStreamSourceCache.get(host) ?? '', patch.totalLength);
        host.classList.remove(TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS);
        host.classList.add(
            'theia-mod-markdown',
            TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS,
            TRANSCRIPT_STREAMING_HYBRID_CLASS,
        );
        host.dataset.transcriptStreamParsedLen = String(cleanLength);
        host.dataset.transcriptStreamParsedAt = String(Date.now());
        enhanceTranscriptMarkdownRichContent(host);
        this.attachTranscriptMarkdownLinkHandler(host);
    }

    /** Upgrade every streaming host under `root` to full rendered markdown (turn settled). */
    settleTranscriptStreamingContent(root: ParentNode): void {
        // Claude-Code-style: collapse tool groups once every pill inside finished successfully.
        for (const group of root.querySelectorAll<HTMLDetailsElement>('details.theia-mobile-agent-tool-group[open]')) {
            if (!group.querySelector('.theia-mobile-agent-tool-pill.theia-mod-running, .theia-mobile-agent-tool-pill.theia-mod-failed')) {
                group.open = false;
            }
        }
        const selector = [
            `.${TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS}`,
            `.${TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS}`,
        ].join(', ');
        for (const host of root.querySelectorAll<HTMLElement>(selector)) {
            // Prefer the smoother's full received text: the rendered DOM (and its dataset) may
            // still hold only the revealed prefix when the turn settles mid-animation.
            const pendingFullText = this.streamSmoothEntries.get(host)?.target;
            this.cancelStreamSmoothing(host);
            const content = pendingFullText ?? transcriptStreamSourceCache.get(host) ?? host.textContent ?? '';
            this.renderTranscriptMarkdown(host, content, { preserveStreamingDom: true });
        }
        // Deferred rows still show a plain excerpt until the IntersectionObserver hydrates them. A
        // settled row must end as rendered markdown, so hydrate its pending hosts now.
        for (const host of root.querySelectorAll<HTMLElement>(`[${TRANSCRIPT_DEFER_PENDING_ATTR}="markdown"]`)) {
            hydrateDeferredTranscriptMarkdown(host, (target, content) => this.renderTranscriptMarkdown(target, content));
        }
    }

    protected attachTranscriptMarkdownLinkHandler(host: HTMLElement): void {
        if (host.dataset.transcriptMarkdownLinks === '1') {
            return;
        }
        host.dataset.transcriptMarkdownLinks = '1';
        host.addEventListener('click', event => {
            let target = event.target as HTMLElement | null;
            while (target && target.tagName !== 'A') {
                target = target.parentElement;
            }
            if (!target) {
                return;
            }
            const href = target.getAttribute('href');
            if (!href) {
                return;
            }
            const pullRequest = readTranscriptPullRequestChip(target);
            if (pullRequest) {
                event.preventDefault();
                event.stopPropagation();
                this.openTranscriptPullRequestChip(pullRequest);
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            void this.openTranscriptPreviewUrlFromLink(href).then(handled => {
                if (handled) {
                    return;
                }
                if (this.normalizeTranscriptPreviewLink(href)) {
                    // A dev-preview URL that could not be resolved. Opening it in a new tab would
                    // point the user's OWN machine at localhost:<port> — a guaranteed dead page on
                    // a remote deployment. Explain instead.
                    MobileSnackbar.show(
                        nls.localize(
                            'qaap/mobileProjects/previewLinkUnavailable',
                            'That preview is not running right now. Use the Preview view to start it.'
                        ),
                        { kind: 'warning' },
                    );
                    return;
                }
                // A plain click on an http(s) link opens the integrated browser; modifier clicks and
                // non-http links keep opening a new tab / the system handler as before.
                if (isAbsoluteHttpHref(href) && isPlainPrimaryClick(event)) {
                    void openTranscriptLinkInIntegratedBrowser(href, url => { window.open(url, '_blank', 'noopener'); });
                    return;
                }
                window.open(href, '_blank', 'noopener');
            });
        });
    }

    linkifyTranscriptPreviewUrls(content: string | undefined | null): string {
        // Agents often quote the preview as an inline code span (`http://localhost:5173`). The bare-URL
        // pattern below needs whitespace, "(" or a quote before the URL, so the code span is linked first.
        const text = (content ?? '').replace(
            /`((?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?):\d{2,5}(?:\/[^\s\x60"'<>)\]}]*)?)`/gi,
            (_match, rawUrl: string) => {
                const url = rawUrl.replace(/[,.;:]+$/, '');
                const tail = rawUrl.slice(url.length);
                return '[`' + url + '`](' + url + ')' + tail;
            },
        );
        return text.replace(
            /(^|[\s("'])((?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?):\d{2,5}(?:\/[^\s\x60"'<>)\]}]*)?|\/qaap-dev\/\d{2,5}(?:\/[^\s\x60"'<>)\]}]*)?|\/qaap-preview\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\/[^\s\x60"'<>)\]}]*)?|https?:\/\/[0-9a-f]{32}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){2,}(?::\d{2,5})?(?:\/[^\s\x60"'<>)\]}]*)?)/gi,
            (match, prefix: string, rawUrl: string, offset: number) => {
                // Avoid slicing the entire accumulated stream for every URL.
                // lastIndexOf preserves the markdown-context checks while
                // keeping a URL-heavy stream linear instead of quadratic.
                const lastOpenBracket = text.lastIndexOf('[', offset);
                const lastCloseBracket = text.lastIndexOf(']', offset);
                const lastLinkStart = text.lastIndexOf('](', offset);
                const lastLinkEnd = text.lastIndexOf(')', offset);
                if (lastOpenBracket > lastCloseBracket || lastLinkStart > lastLinkEnd) {
                    return match;
                }
                const url = rawUrl.replace(/[,.;:]+$/, '');
                const tail = rawUrl.slice(url.length);
                return prefix + '[' + url + '](' + url + ')' + tail;
            },
        );
    }

    cleanTranscriptDisplayText(content: string | undefined | null): string {
        const text = content ?? '';
        return collapseExactRepeatedText(text
            .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
            .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
            // Gemini links the files it names. A page cannot follow `file:`, and the renderer would show the whole link as text.
            .replace(/\[(`?)([^\]\n`]+)\1\]\(file:\/\/[^)\s]*\)/g, '`$2`'));
    }

}
