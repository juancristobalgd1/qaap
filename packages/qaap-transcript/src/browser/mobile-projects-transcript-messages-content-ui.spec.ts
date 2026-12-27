// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as markdownit from '@theia/core/shared/markdown-it';
import { parseHTML } from 'linkedom';
import {
    TRANSCRIPT_STREAM_FROZEN_CLASS,
    TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS,
    TRANSCRIPT_STREAM_TAIL_CLASS,
    applyStreamingMarkdownHtmlPatch,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-streaming-markdown-view';
import {
    extractTranscriptPreviewId,
    isTranscriptPreviewHrefShellSelf,
    MobileProjectsTranscriptMessagesContentUi,
    normalizeTranscriptPreviewHref,
    TRANSCRIPT_STREAMING_HYBRID_CLASS,
    TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS,
    TRANSCRIPT_STREAMING_INCREMENTAL_MIN_CHARS,
    TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS,
    transcriptContentNeedsStreamingMarkdown,
} from './mobile-projects-transcript-messages-content-ui';
import { resolveMarkdownStreamStablePrefixLength } from '@theia/qaap-transcript-overlay/lib/common/qaap-transcript-streaming-markdown';
import { QaapTranscriptMarkdownWorkerClient } from './qaap-transcript-markdown-worker-client';
import { registerDeferredTranscriptMarkdown } from './qaap-transcript-row-defer';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { registerTranscriptIntegratedBrowserOpener } from './qaap-transcript-link-opener';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { enhanceTranscriptCaptureDirectives, TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS } from './qaap-transcript-capture-pending-ui';

disableImportJSDOM();

describe('MobileProjectsTranscriptMessagesContentUi', () => {

    useSuiteJSDOM();

    const { document } = parseHTML('<!DOCTYPE html><html><body></body></html>');
    let previousDocument: Document | undefined;

    // Per test: the root JSDOM hook re-creates `document` when an earlier suite disabled JSDOM.
    beforeEach(() => {
        previousDocument = globalThis.document;
        (globalThis as typeof globalThis & { document: Document }).document = document as unknown as Document;
    });

    afterEach(() => {
        if (previousDocument) {
            (globalThis as typeof globalThis & { document: Document }).document = previousDocument;
        }
    });

    // Opening a preview link first asks the backend for the section's live preview
    // (`fetchQaapCurrentDevPreview`). Unstubbed, that is a real request to jsdom's origin,
    // http://localhost:80: refused at once on Linux and macOS, but Windows retries the refused SYN
    // for about 2 s, past mocha's timeout. Answer as a backend with no live claim does.
    let previousFetch: typeof globalThis.fetch;
    beforeEach(() => {
        previousFetch = globalThis.fetch;
        globalThis.fetch = async () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    });

    afterEach(() => {
        globalThis.fetch = previousFetch;
    });

    beforeEach(() => {
        if (typeof window !== 'undefined') {
            const testWindow = window as Partial<Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame'>>;
            delete testWindow.requestAnimationFrame;
            delete testWindow.cancelAnimationFrame;
        }
        QaapTranscriptMarkdownWorkerClient.resetForTests();
        const client = QaapTranscriptMarkdownWorkerClient.get();
        (client as unknown as { requestStreamingPatch: () => void }).requestStreamingPatch = () => { /* tested via direct HTML patch */ };
    });

    /** Streams `seconds` of text on a display of `hz`, where each render blocks the next frame for `renderMs`. */
    function streamOnDisplay(hz: number, renderMs: number, seconds: number): { renders: string[]; whileStreaming: number; text: string } {
        const realNow = Date.now;
        let now = 1_000_000;
        let frame: (() => void) | undefined;
        const testWindow = window as unknown as { requestAnimationFrame(callback: () => void): number; cancelAnimationFrame(): void };
        testWindow.requestAnimationFrame = callback => { frame = callback; return 1; };
        testWindow.cancelAnimationFrame = () => { frame = undefined; };
        Date.now = () => now;
        const renders: string[] = [];
        let whileStreaming = 0;
        let streamEnd = 0;
        let blocked = 0;
        class Counting extends MobileProjectsTranscriptMessagesContentUi {
            protected override shouldBypassStreamSmoothing(): boolean {
                return false;
            }
            protected override renderTranscriptStreamingMarkdownNow(_host: HTMLElement, clean: string): void {
                renders.push(clean);
                whileStreaming += now < streamEnd ? 1 : 0;
                blocked = renderMs;
            }
        }
        const ui = new Counting({} as never);
        const host = { isConnected: true } as HTMLElement;
        let text = 'start ';
        let words = 0;
        ui.renderTranscriptStreamingMarkdown(host, text);
        renders.length = 0;
        try {
            const end = now + seconds * 1000;
            streamEnd = end;
            let nextDelta = now;
            while (now < end || frame) {
                if (now < end && now >= nextDelta) {
                    // Never repeating: the display cleaner collapses exactly repeated text.
                    text += `word${words++} of ${words * 7} `;
                    ui.renderTranscriptStreamingMarkdown(host, text);
                    nextDelta += 25;
                }
                now += Math.max(1000 / hz, blocked);
                blocked = 0;
                const run = frame;
                frame = undefined;
                run?.();
            }
        } finally {
            Date.now = realNow;
        }
        return { renders, whileStreaming, text: text.trim() };
    }

    it('smooths a stream in about 30 renders a second, whatever the display rate, and ends on the exact text', () => {
        for (const hz of [60, 120]) {
            const { renders, whileStreaming, text } = streamOnDisplay(hz, 0, 4);
            expect(whileStreaming, `${hz} Hz`).to.be.within(100, 122);
            expect(renders[renders.length - 1]).to.equal(text);
            expect(renders.every(render => text.startsWith(render))).to.equal(true);
        }
    });

    it('renders less often when a render does not fit the frame budget', () => {
        const { renders, whileStreaming, text } = streamOnDisplay(120, 90, 4);
        expect(whileStreaming).to.be.within(20, 42);
        expect(renders[renders.length - 1]).to.equal(text);
    });

    it('skips the capture walk for a streamed message with no directive, and still removes a stale chip', () => {
        const row = document.createElement('div');
        row.className = 'theia-mobile-agent-transcript-msg';
        const host = document.createElement('div');
        host.innerHTML = '<p>plain <strong>text</strong></p>';
        row.append(host);
        let walks = 0;
        const doc = host.ownerDocument as Document & { createTreeWalker: Document['createTreeWalker'] };
        const original = doc.createTreeWalker;
        doc.createTreeWalker = ((...args: Parameters<Document['createTreeWalker']>) => {
            walks++;
            return original.apply(doc, args);
        }) as Document['createTreeWalker'];
        try {
            expect(enhanceTranscriptCaptureDirectives(host)).to.equal(0);
            expect(walks).to.equal(0);
            expect(host.innerHTML).to.equal('<p>plain <strong>text</strong></p>');
            const chip = document.createElement('div');
            chip.className = TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS;
            host.append(chip);
            enhanceTranscriptCaptureDirectives(host);
            expect(host.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.equal(null);
        } finally {
            doc.createTreeWalker = original;
        }
    });

    it('renderTranscriptStreamingMarkdown keeps plain prose cheap but formats short Markdown streams incrementally', () => {
        const host = document.createElement('div');
        host.className = 'theia-mobile-agent-transcript-content';
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        ui.renderTranscriptStreamingMarkdown(host, 'Hello world');
        expect(host.classList.contains(TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS)).to.equal(true);
        expect(host.classList.contains(TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS)).to.equal(false);

        ui.renderTranscriptStreamingMarkdown(host, '**Hello** `world`');
        expect(host.classList.contains(TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS)).to.equal(false);
        expect(host.classList.contains(TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS)).to.equal(true);
    });

    it('renderTranscriptMarkdown paints settled markdown formatted on first paint, without the worker', () => {
        const host = document.createElement('div');
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        const client = QaapTranscriptMarkdownWorkerClient.get();
        let workerCalls = 0;
        (client as unknown as { requestParse: () => void }).requestParse = () => { workerCalls++; };

        ui.renderTranscriptMarkdown(host, '**Agent response**');

        expect(host.classList.contains('theia-mod-markdown')).to.equal(true);
        expect(host.querySelector('strong')?.textContent).to.equal('Agent response');
        expect(host.textContent).to.not.contain('**');
        expect(workerCalls).to.equal(0);
    });

    it('shows the name of a linked local file, never the link', () => {
        const ui = new MobileProjectsTranscriptMessagesContentUi({} as never);
        expect(ui.cleanTranscriptDisplayText('See [LICENSE](file:///w/LICENSE), [`a.ts`](file:///w/src/a.ts#L3) and [docs](https://x.dev).'))
            .to.equal('See `LICENSE`, `a.ts` and [docs](https://x.dev).');
    });

    it('keeps the same message streaming blocks visible until its settled worker result arrives', () => {
        const host = document.createElement('div');
        const row = document.createElement('div');
        row.append(host);
        document.body.append(row);
        const ui = new MobileProjectsTranscriptMessagesContentUi({ transcriptMarkdownIt: markdownit() } as never);
        const content = `${'Long settled answer '.repeat(1200)}**complete**`;
        ui.renderTranscriptStreamingMarkdown(host, content);
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 12,
            totalLength: 16,
            frozenHtml: '<p>Already shown</p>',
            tailHtml: '<p>live tail</p>',
        });
        const frozenBlock = host.querySelector(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)?.firstElementChild;
        const tailBlock = host.querySelector(`.${TRANSCRIPT_STREAM_TAIL_CLASS}`)?.firstElementChild;
        const streamSource = host.textContent;
        let settle: ((target: HTMLElement, html: string, cleanLength: number) => void) | undefined;
        const client = QaapTranscriptMarkdownWorkerClient.get();
        (client as unknown as { requestParse: unknown }).requestParse = (
            _target: HTMLElement,
            _content: string,
            apply: (target: HTMLElement, html: string, cleanLength: number) => void,
        ) => { settle = apply; };

        ui.settleTranscriptStreamingContent(row);

        expect(host.querySelector(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)?.firstElementChild).to.equal(frozenBlock);
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_TAIL_CLASS}`)?.firstElementChild).to.equal(tailBlock);
        expect(frozenBlock?.isConnected).to.equal(true);
        expect(tailBlock?.isConnected).to.equal(true);
        expect(settle).to.be.a('function');
        expect(host.textContent).to.equal(streamSource);
        settle!(host, '<p>final result</p>', 40);
        expect(host.innerHTML).to.contain('final result');
        expect(frozenBlock?.isConnected).to.equal(false);
        row.remove();
    });

    it('decorates deferred long capture directives against their connected row state', () => {
        const ui = new MobileProjectsTranscriptMessagesContentUi({ transcriptMarkdownIt: markdownit() } as never);
        const client = QaapTranscriptMarkdownWorkerClient.get();
        let apply: ((target: HTMLElement, html: string, cleanLength: number) => void) | undefined;
        (client as unknown as { requestParse: unknown }).requestParse = (
            _target: HTMLElement,
            _content: string,
            callback: (target: HTMLElement, html: string, cleanLength: number) => void,
        ) => { apply = callback; };

        const row = document.createElement('div');
        row.className = 'theia-mobile-agent-transcript-msg';
        row.dataset.qaapCaptureExpiresAt = String(Date.now() - 1);
        const host = document.createElement('div');
        row.append(host);
        document.body.append(row);
        const longParagraph = 'Long answer. '.repeat(1800);
        const source = `${longParagraph}\n\n[QAAP capture: /]`;
        ui.renderTranscriptMarkdown(host, source);
        apply!(host, `<p>${longParagraph}</p><p>[QAAP capture: /]</p>`, source.length);

        const chip = host.querySelector<HTMLElement>(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`);
        expect(chip?.classList.contains('theia-mod-unavailable')).to.equal(true);
        expect(chip?.textContent).to.contain('Screenshot not available');
        expect(chip?.textContent).to.not.contain('Processing screenshot');
        row.remove();

        const evidenceRow = document.createElement('div');
        evidenceRow.className = 'theia-mobile-agent-transcript-msg';
        const evidenceHost = document.createElement('div');
        const evidence = document.createElement('img');
        evidence.src = '/qaap/api/agent-conversations/c1/visual-verifications/image-1';
        evidenceRow.append(evidenceHost, evidence);
        document.body.append(evidenceRow);
        ui.renderTranscriptMarkdown(evidenceHost, source);
        apply!(evidenceHost, `<p>${longParagraph}</p><p>[QAAP capture: /]</p>`, source.length);
        expect(evidenceRow.querySelector(`.${TRANSCRIPT_CAPTURE_PENDING_CHIP_CLASS}`)).to.equal(null);
        evidenceRow.remove();
    });

    it('shows long settled content immediately on new or recycled hosts', () => {
        const ui = new MobileProjectsTranscriptMessagesContentUi({ transcriptMarkdownIt: markdownit() } as never);
        const client = QaapTranscriptMarkdownWorkerClient.get();
        const pending: Array<(target: HTMLElement, html: string, cleanLength: number) => void> = [];
        (client as unknown as { requestParse: unknown }).requestParse = (
            _target: HTMLElement,
            _content: string,
            apply: (target: HTMLElement, html: string, cleanLength: number) => void,
        ) => { pending.push(apply); };
        const long = `${'Current response '.repeat(1200)}end`;
        const fresh = document.createElement('div');
        ui.renderTranscriptMarkdown(fresh, long);
        expect(fresh.textContent).to.equal(long);
        const recycled = document.createElement('div');
        recycled.textContent = 'Old row content';
        ui.renderTranscriptMarkdown(recycled, long);
        expect(recycled.textContent).to.equal(long);
        expect(pending).to.have.length(2);
    });

    it('renderTranscriptMarkdown paints a short historical (deferred) row in full, formatted', () => {
        const host = document.createElement('div');
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);

        ui.renderTranscriptMarkdown(host, '# Title\n\nSome `code` and **bold**.', { defer: true });

        expect(host.querySelector('h1')?.textContent).to.equal('Title');
        expect(host.querySelector('code')).to.not.equal(null);
        expect(host.classList.contains('theia-mod-deferred-markdown')).to.equal(false);
    });

    it('renderTranscriptMarkdown shows a long deferred row as a formatted excerpt with balanced fences', () => {
        const host = document.createElement('div');
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        const long = `**Intro** line\n${'word '.repeat(50)}\n\n\`\`\`ts\n${'const x = 1;\n'.repeat(400)}\`\`\``;

        ui.renderTranscriptMarkdown(host, long, { defer: true });

        expect(host.classList.contains('theia-mod-deferred-markdown')).to.equal(true);
        expect(host.querySelector('strong')?.textContent).to.equal('Intro');
        expect(host.textContent).to.not.contain('**');
        // The fence opened inside the excerpt is cut, so no half code block swallows the excerpt.
        expect(host.querySelector('pre')).to.equal(null);
    });

    it('transcriptContentNeedsStreamingMarkdown detects fenced code and tables', () => {
        expect(transcriptContentNeedsStreamingMarkdown('short prose')).to.equal(false);
        expect(transcriptContentNeedsStreamingMarkdown('**bold** and `inline code`')).to.equal(true);
        expect(transcriptContentNeedsStreamingMarkdown('- first item\n- second item')).to.equal(true);
        expect(transcriptContentNeedsStreamingMarkdown('```js\nx\n```')).to.equal(true);
        expect(transcriptContentNeedsStreamingMarkdown('| a | b |\n|---|---|')).to.equal(true);
        expect(transcriptContentNeedsStreamingMarkdown('word '.repeat(TRANSCRIPT_STREAMING_INCREMENTAL_MIN_CHARS))).to.equal(true);
    });

    it('renderTranscriptStreamingMarkdown uses hybrid mode for short fenced code', () => {
        const host = document.createElement('div');
        host.className = 'theia-mobile-agent-transcript-content';
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        ui.renderTranscriptStreamingMarkdown(host, '```js\nconst x = 1;\n```');
        expect(host.classList.contains(TRANSCRIPT_STREAMING_HYBRID_CLASS)).to.equal(true);
        expect(host.classList.contains(TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS)).to.equal(false);
    });

    it('renderTranscriptStreamingMarkdown mounts hybrid plain preview for long streams', () => {
        const host = document.createElement('div');
        host.className = 'theia-mobile-agent-transcript-content';
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        const long = '# Title\n\n' + 'word '.repeat(TRANSCRIPT_STREAMING_INCREMENTAL_MIN_CHARS);
        ui.renderTranscriptStreamingMarkdown(host, long);
        expect(host.classList.contains(TRANSCRIPT_STREAMING_HYBRID_CLASS)).to.equal(true);
        expect(host.classList.contains(TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS)).to.equal(false);
        const preview = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS}`);
        expect(preview?.textContent).to.contain('# Title');
    });

    it('renderTranscriptStreamingMarkdown updates plain preview suffix while worker HTML is partial', () => {
        const host = document.createElement('div');
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        const prefix = '# Title\n\n' + 'word '.repeat(TRANSCRIPT_STREAMING_INCREMENTAL_MIN_CHARS);
        ui.renderTranscriptStreamingMarkdown(host, prefix);
        host.dataset.qaapStreamTotalLength = String(prefix.length);
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 0,
            totalLength: prefix.length,
            tailHtml: '<h1>Title</h1>',
        });
        host.classList.add('theia-mod-markdown', TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS, TRANSCRIPT_STREAMING_HYBRID_CLASS);
        ui.renderTranscriptStreamingMarkdown(host, prefix + 'live');
        const preview = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS}`);
        expect(preview?.textContent).to.equal('live');
        expect(host.querySelector('h1')?.textContent).to.equal('Title');
    });

    it('applyTranscriptStreamingMarkdownHtml mounts worker frozen/tail without markdown-it on host', () => {
        const host = document.createElement('div');
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        const long = '# Title\n\n' + 'word '.repeat(TRANSCRIPT_STREAMING_INCREMENTAL_MIN_CHARS);
        ui.renderTranscriptStreamingMarkdown(host, long);
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 0,
            totalLength: long.length,
            tailHtml: '<h1>Title</h1><p>Rendered</p>',
        });
        host.classList.remove(TRANSCRIPT_STREAMING_PLAIN_TEXT_CLASS);
        host.classList.add('theia-mod-markdown', TRANSCRIPT_STREAMING_INCREMENTAL_MARKDOWN_CLASS);
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)).to.not.equal(null);
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_TAIL_CLASS}`)).to.not.equal(null);
        expect(host.querySelector('h1')?.textContent).to.equal('Title');
    });

    it('renderTranscriptStreamingMarkdown stays fast across many SSE-sized updates', () => {
        const host = document.createElement('div');
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        const prefix = '## Streaming\n\n' + 'line of prose. '.repeat(400);
        const start = performance.now();
        for (let i = 0; i < 600; i++) {
            ui.renderTranscriptStreamingMarkdown(host, prefix + ' token-' + i);
        }
        const elapsedMs = performance.now() - start;
        expect(elapsedMs).to.be.below(120);
        expect(host.classList.contains(TRANSCRIPT_STREAMING_HYBRID_CLASS)).to.equal(true);
    });

    it('recognizes identity proxy and isolated-origin links as integrated previews', () => {
        const origin = 'https://app.qaap.example';
        const previewId = 'project-conversation-run-a1b2c3';
        expect(normalizeTranscriptPreviewHref(`/qaap-preview/${previewId}/dashboard`, origin))
            .to.equal(`${origin}/qaap-preview/${previewId}/dashboard`);
        const hostLabel = '0123456789abcdef0123456789abcdef';
        const isolated = `https://${hostLabel}.previews.qaap.example/dashboard?tab=1`;
        expect(normalizeTranscriptPreviewHref(isolated, origin)).to.equal(isolated);
        expect(extractTranscriptPreviewId(isolated, origin)).to.equal(hostLabel);
        // Canonical ids are never host labels; only the 32-hex capability shape is isolated.
        expect(extractTranscriptPreviewId(`https://${previewId}.preview.qaap.example/`, origin)).to.equal(undefined);
        expect(extractTranscriptPreviewId(`https://${hostLabel}.example/`, origin)).to.equal(undefined);
        expect(normalizeTranscriptPreviewHref('https://example.com/dashboard', origin)).to.equal(undefined);
        expect(normalizeTranscriptPreviewHref('/qaap-preview/api/probe', origin)).to.equal(undefined);
        expect(normalizeTranscriptPreviewHref(`ftp://${hostLabel}.previews.qaap.example/`, origin)).to.equal(undefined);
    });

    it('isTranscriptPreviewHrefShellSelf detects the IDE URL itself', () => {
        const origin = 'http://localhost:3000';
        expect(isTranscriptPreviewHrefShellSelf('http://localhost:3000', origin)).to.equal(true);
        expect(isTranscriptPreviewHrefShellSelf('http://localhost:3000/', origin)).to.equal(true);
        expect(isTranscriptPreviewHrefShellSelf('http://127.0.0.1:3000', origin)).to.equal(true);
        expect(isTranscriptPreviewHrefShellSelf('http://localhost:5173', origin)).to.equal(false);
        expect(isTranscriptPreviewHrefShellSelf('/qaap-dev/5173/', origin)).to.equal(false);
        expect(isTranscriptPreviewHrefShellSelf('/qaap-preview/project-run-abc/', origin)).to.equal(false);
    });

    it('openTranscriptPreviewUrlFromLink treats shell-self links as already-here', async () => {
        let selectedTab = '';
        let snackbarKind: string | undefined;
        const host = {
            transcriptComposerSummary: { id: 'conversation' },
            transcriptOpenSummary: { id: 'conversation' },
            transcriptOpenProject: { id: 'project', name: 'Project' },
            projects: [{ id: 'project', name: 'Project' }],
            projectsService: {
                recordProjectPreviewUrl: async (): Promise<void> => undefined,
            },
            executionSurfaceTabsUi: {
                selectTranscriptTab: (tab: string): void => {
                    selectedTab = tab;
                },
            },
            transcriptPreviewRequestPending: false,
            transcriptPreviewRequestRunning: false,
        };
        const ui = new MobileProjectsTranscriptMessagesContentUi(host as never);
        (ui as unknown as { previewPublicOrigin: () => string }).previewPublicOrigin = () => 'http://localhost:3000';
        const snackbar = MobileSnackbar as typeof MobileSnackbar & { show: typeof MobileSnackbar.show };
        const originalShow = snackbar.show;
        let shown = false;
        snackbar.show = (_message, options) => {
            shown = true;
            snackbarKind = options?.kind;
        };
        try {
            const opened = await ui.openTranscriptPreviewUrlFromLink('http://localhost:3000');
            expect(opened).to.equal(true);
            expect(selectedTab).to.equal('');
            expect(shown).to.equal(true);
            expect(snackbarKind === undefined || snackbarKind === 'default').to.equal(true);
        } finally {
            snackbar.show = originalShow;
        }
    });

    it('markdown links open the integrated browser on a plain click and a new tab on a modifier click', async () => {
        const ui = new MobileProjectsTranscriptMessagesContentUi({} as never);
        const dom = parseHTML('<html><body><div id="md"><p><a href="https://example.com/docs">docs</a></p></div></body></html>');
        const host = dom.document.getElementById('md') as unknown as HTMLElement;
        (ui as unknown as { attachTranscriptMarkdownLinkHandler(host: HTMLElement): void }).attachTranscriptMarkdownLinkHandler(host);
        const integrated: string[] = [];
        const tabs: string[] = [];
        const registration = registerTranscriptIntegratedBrowserOpener(async url => { integrated.push(url); return true; });
        const originalOpen = window.open;
        window.open = ((url?: string | URL) => { tabs.push(String(url)); return undefined; }) as unknown as typeof window.open;
        try {
            const link = host.querySelector('a') as unknown as HTMLElement;
            const makeClick = (extra: object): Event => Object.assign(new dom.Event('click', { bubbles: true, cancelable: true }), { button: 0 }, extra) as unknown as Event;
            const plain = makeClick({});
            link.dispatchEvent(plain);
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(plain.defaultPrevented).to.equal(true);
            expect(integrated).to.deep.equal(['https://example.com/docs']);
            expect(tabs).to.deep.equal([]);

            link.dispatchEvent(makeClick({ metaKey: true }));
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(integrated).to.deep.equal(['https://example.com/docs']);
            expect(tabs).to.deep.equal(['https://example.com/docs']);
        } finally {
            window.open = originalOpen;
            registration.dispose();
        }
    });

    it('linkifies previewId URLs returned as plain agent text', () => {
        const ui = new MobileProjectsTranscriptMessagesContentUi({} as never);
        const previewId = 'project-conversation-run-a1b2c3';
        const isolated = 'https://0123456789abcdef0123456789abcdef.previews.qaap.example/';
        const linked = ui.linkifyTranscriptPreviewUrls(
            `Abre /qaap-preview/${previewId}/ o ${isolated}`,
        );
        expect(linked).to.contain(`[/qaap-preview/${previewId}/](/qaap-preview/${previewId}/)`);
        expect(linked).to.contain(`[${isolated}](${isolated})`);
    });

    it('links a localhost dev URL quoted as an inline code span to the preview link', () => {
        const ui = new MobileProjectsTranscriptMessagesContentUi({} as never);
        const linked = ui.linkifyTranscriptPreviewUrls('La preview queda en `http://localhost:5173` ahora.');
        expect(linked).to.contain('[`http://localhost:5173`](http://localhost:5173)');
        // Plain text around the link is untouched and the URL is not linked twice.
        expect(linked).to.not.contain('[`http://localhost:5173`](http://localhost:5173)](');
    });

    it('stops preview URL linkification and normalization before JSON quote delimiters', () => {
        const ui = new MobileProjectsTranscriptMessagesContentUi({} as never);
        const linked = ui.linkifyTranscriptPreviewUrls('{"url":"http://127.0.0.1:3001/","httpStatus":200}');
        expect(linked).to.equal('{"url":"[http://127.0.0.1:3001/](http://127.0.0.1:3001/)","httpStatus":200}');
        expect(normalizeTranscriptPreviewHref('http://127.0.0.1:3001/","httpStatus":200', 'http://localhost:63966'))
            .to.equal('http://localhost:63966/qaap-dev/3001/');
        expect(normalizeTranscriptPreviewHref('http://localhost:63966/qaap-dev/3001/%22,%22httpStatus%22:200', 'http://localhost:63966'))
            .to.equal('http://localhost:63966/qaap-dev/3001/');
    });

    it('validates an isolated-origin link by host label although the probe reports the canonical id', async () => {
        const hostLabel = '0123456789abcdef0123456789abcdef';
        const isolated = `https://${hostLabel}.previews.qaap.example/`;
        let selectedTab = '';
        const project = { id: 'project', name: 'Project' };
        const summary = { id: 'conversation' };
        const host = {
            transcriptComposerSummary: summary,
            transcriptOpenSummary: summary,
            transcriptOpenProject: project,
            projects: [project],
            projectsService: { recordProjectPreviewUrl: async (): Promise<void> => undefined },
            executionSurfaceTabsUi: { selectTranscriptTab: (tab: string): void => { selectedTab = tab; } },
            transcriptPreviewRequestPending: true,
            transcriptPreviewRequestRunning: true,
        };
        const ui = new MobileProjectsTranscriptMessagesContentUi(host as never);
        const probed: string[] = [];
        const testUi = ui as unknown as {
            previewPublicOrigin: () => string;
            probePreviewIdentity: (id: string) => Promise<{ ready: boolean; previewUrl: string; previewId: string }>;
        };
        testUi.previewPublicOrigin = () => 'https://app.qaap.example';
        testUi.probePreviewIdentity = async id => {
            probed.push(id);
            return { ready: true, previewUrl: isolated, previewId: 'u-alice-w-ws-p-app-x-1-abcdefgh' };
        };
        const snackbar = MobileSnackbar as typeof MobileSnackbar & { show: typeof MobileSnackbar.show };
        const originalShow = snackbar.show;
        snackbar.show = () => { /* no DOM timer in this unit test */ };
        try {
            expect(await ui.openTranscriptPreviewUrlFromLink(isolated)).to.equal(true);
            expect(probed).to.deep.equal([hostLabel]);
            expect(selectedTab).to.equal('preview');
            expect(host.transcriptOpenProject).to.deep.include({ previewUrl: isolated });
        } finally {
            snackbar.show = originalShow;
        }
    });

    it('validates an identity link and selects the integrated Preview tab', async () => {
        const previewId = 'project-conversation-run-a1b2c3';
        const verifiedUrl = 'https://0123456789abcdef0123456789abcdef.previews.qaap.example/';
        let selectedTab = '';
        let persistedUrl = '';
        const project = { id: 'project', name: 'Project' };
        const summary = { id: 'conversation' };
        const host = {
            transcriptComposerSummary: summary,
            transcriptOpenSummary: summary,
            transcriptOpenProject: project,
            projects: [project],
            projectsService: {
                recordProjectPreviewUrl: async (_project: unknown, url: string): Promise<void> => {
                    persistedUrl = url;
                },
            },
            executionSurfaceTabsUi: {
                selectTranscriptTab: (tab: string): void => {
                    selectedTab = tab;
                },
            },
            transcriptPreviewRequestPending: true,
            transcriptPreviewRequestRunning: true,
        };
        const ui = new MobileProjectsTranscriptMessagesContentUi(host as never);
        const testUi = ui as unknown as {
            previewPublicOrigin: () => string;
            probePreviewIdentity: (id: string) => Promise<{ ready: boolean; previewUrl: string; previewId: string }>;
        };
        testUi.previewPublicOrigin = () => 'https://app.qaap.example';
        testUi.probePreviewIdentity = async id => ({ ready: true, previewUrl: verifiedUrl, previewId: id });
        const snackbar = MobileSnackbar as typeof MobileSnackbar & { show: typeof MobileSnackbar.show };
        const originalShow = snackbar.show;
        snackbar.show = () => { /* no DOM timer in this unit test */ };
        try {
            const opened = await ui.openTranscriptPreviewUrlFromLink(`/qaap-preview/${previewId}/`);
            expect(opened).to.equal(true);
            expect(selectedTab).to.equal('preview');
            expect(persistedUrl).to.equal(verifiedUrl);
            expect(host.transcriptOpenProject).to.deep.include({ previewUrl: verifiedUrl });
            expect(host.transcriptPreviewRequestPending).to.equal(false);
            expect(host.transcriptPreviewRequestRunning).to.equal(false);
        } finally {
            snackbar.show = originalShow;
        }
    });

    it('opens the project preview widget before selecting the Browser tab', async () => {
        const previewId = 'project-conversation-run-a1b2c3';
        const verifiedUrl = 'https://0123456789abcdef0123456789abcdef.previews.qaap.example/';
        const order: string[] = [];
        const project = { id: 'project', name: 'Project' };
        const summary = { id: 'conversation' };
        const host = {
            transcriptComposerSummary: summary,
            transcriptOpenSummary: summary,
            transcriptOpenProject: project,
            projects: [project],
            projectBootstrap: {
                openPreview: async (url: string): Promise<void> => {
                    order.push(`open:${url}`);
                },
            },
            projectsService: {
                recordProjectPreviewUrl: async (): Promise<void> => undefined,
            },
            executionSurfaceTabsUi: {
                selectTranscriptTab: (tab: string): void => {
                    order.push(`tab:${tab}`);
                },
            },
            transcriptPreviewRequestPending: true,
            transcriptPreviewRequestRunning: true,
        };
        const ui = new MobileProjectsTranscriptMessagesContentUi(host as never);
        const testUi = ui as unknown as {
            previewPublicOrigin: () => string;
            probePreviewIdentity: (id: string) => Promise<{ ready: boolean; previewUrl: string; previewId: string }>;
        };
        testUi.previewPublicOrigin = () => 'https://app.qaap.example';
        testUi.probePreviewIdentity = async id => ({ ready: true, previewUrl: verifiedUrl, previewId: id });
        const snackbar = MobileSnackbar as typeof MobileSnackbar & { show: typeof MobileSnackbar.show };
        const originalShow = snackbar.show;
        snackbar.show = () => { /* no DOM timer in this unit test */ };
        try {
            expect(await ui.openTranscriptPreviewUrlFromLink(`/qaap-preview/${previewId}/`)).to.equal(true);
            expect(order).to.deep.equal([`open:${verifiedUrl}`, 'tab:preview']);
        } finally {
            snackbar.show = originalShow;
        }
    });

    it('starts the project preview through the Run app launcher when the linked preview is down', async () => {
        const previewId = 'project-conversation-run-a1b2c3';
        const started: string[] = [];
        const project = { id: 'project', name: 'Project' };
        const summary = { id: 'conversation' };
        const host = {
            transcriptComposerSummary: summary,
            transcriptOpenSummary: summary,
            transcriptOpenProject: project,
            projects: [project],
            requestTranscriptPreview: async (_project: unknown, _summary: unknown, options: unknown): Promise<void> => {
                started.push(JSON.stringify(options));
            },
        };
        const ui = new MobileProjectsTranscriptMessagesContentUi(host as never);
        const testUi = ui as unknown as {
            previewPublicOrigin: () => string;
            probePreviewIdentity: (id: string) => Promise<{ ready: boolean; previewUrl: string; previewId: string }>;
        };
        testUi.previewPublicOrigin = () => 'https://app.qaap.example';
        testUi.probePreviewIdentity = async id => ({ ready: false, previewUrl: '', previewId: id });
        const snackbar = MobileSnackbar as typeof MobileSnackbar & { show: typeof MobileSnackbar.show };
        const originalShow = snackbar.show;
        snackbar.show = () => { /* no DOM timer in this unit test */ };
        try {
            expect(await ui.openTranscriptPreviewUrlFromLink(`/qaap-preview/${previewId}/`)).to.equal(true);
            expect(started).to.deep.equal([JSON.stringify({ revealPreviewTab: true, allowAgentFallback: false })]);
        } finally {
            snackbar.show = originalShow;
        }
    });

    it('settleTranscriptStreamingContent ends streamed markdown as rendered HTML, not plain text', () => {
        const row = document.createElement('div');
        const host = document.createElement('div');
        host.className = 'theia-mod-streaming-plain-text';
        host.textContent = 'Use **bold** here';
        row.append(host);
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        const client = QaapTranscriptMarkdownWorkerClient.get();
        (client as unknown as { requestParse: unknown }).requestParse = (
            target: HTMLElement,
            content: string,
            _apply: unknown,
            fallbackSync: (target: HTMLElement, content: string) => void,
        ) => fallbackSync(target, content);

        ui.settleTranscriptStreamingContent(row);

        expect(host.querySelector('strong')?.textContent).to.equal('bold');
        expect(host.textContent).to.not.contain('**');
    });

    it('settles a worker-rendered answer without replacing blocks that already match final markdown', () => {
        const content = `Finished paragraph.\n\n${'**answer**'}`;
        const stableLength = resolveMarkdownStreamStablePrefixLength(content);
        const host = document.createElement('div');
        const row = document.createElement('div');
        row.append(host);
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        const client = QaapTranscriptMarkdownWorkerClient.get();
        (client as unknown as { requestParse: unknown }).requestParse = (
            target: HTMLElement,
            linkedContent: string,
            _apply: unknown,
            fallbackSync: (target: HTMLElement, linkedContent: string) => void,
        ) => fallbackSync(target, linkedContent);

        ui.renderTranscriptStreamingMarkdown(host, content);
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength,
            totalLength: content.length,
            frozenHtml: markdownit().render(content.slice(0, stableLength)),
            tailHtml: markdownit().render(content.slice(stableLength)),
        });
        const frozenBlock = host.querySelector(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)?.firstElementChild;
        const tailBlock = host.querySelector(`.${TRANSCRIPT_STREAM_TAIL_CLASS}`)?.firstElementChild;

        ui.settleTranscriptStreamingContent(row);

        expect(host.querySelector(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)?.firstElementChild).to.equal(frozenBlock);
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_TAIL_CLASS}`)?.firstElementChild).to.equal(tailBlock);
        expect(host.querySelector('strong')?.textContent).to.equal('answer');
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS}`)).to.equal(null);
    });

    it('replaces a stale streaming tail with the final markdown when its block changed', () => {
        const content = '**final answer**';
        const host = document.createElement('div');
        const row = document.createElement('div');
        row.append(host);
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        const client = QaapTranscriptMarkdownWorkerClient.get();
        (client as unknown as { requestParse: unknown }).requestParse = (
            target: HTMLElement,
            linkedContent: string,
            _apply: unknown,
            fallbackSync: (target: HTMLElement, linkedContent: string) => void,
        ) => fallbackSync(target, linkedContent);

        ui.renderTranscriptStreamingMarkdown(host, content);
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 0,
            totalLength: content.length,
            frozenHtml: '',
            tailHtml: '<p>stale partial</p>',
        });

        ui.settleTranscriptStreamingContent(row);

        expect(host.querySelector('strong')?.textContent).to.equal('final answer');
        expect(host.textContent).to.not.contain('stale partial');
    });

    it('settleTranscriptStreamingContent hydrates deferred markdown excerpts it finds', () => {
        const row = document.createElement('div');
        const host = document.createElement('div');
        host.className = 'theia-mod-markdown theia-mod-deferred-markdown';
        host.textContent = 'Excerpt with **bold**';
        row.append(host);
        registerDeferredTranscriptMarkdown({ host, content: 'Excerpt with **bold**' });
        const ui = new MobileProjectsTranscriptMessagesContentUi({
            transcriptMarkdownIt: markdownit(),
        } as never);
        const client = QaapTranscriptMarkdownWorkerClient.get();
        (client as unknown as { requestParse: unknown }).requestParse = (
            target: HTMLElement,
            content: string,
            _apply: unknown,
            fallbackSync: (target: HTMLElement, content: string) => void,
        ) => fallbackSync(target, content);

        ui.settleTranscriptStreamingContent(row);

        expect(host.querySelector('strong')?.textContent).to.equal('bold');
        expect(host.hasAttribute('data-transcript-defer-pending')).to.equal(false);
    });
});
