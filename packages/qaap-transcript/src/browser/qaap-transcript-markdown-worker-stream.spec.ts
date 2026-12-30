// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as markdownit from '@theia/core/shared/markdown-it';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import {
    applyStreamingMarkdownHtmlPatch,
    settleStreamingMarkdownBlocks,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-streaming-markdown-view';
import { patchTranscriptStreamingTailHtml } from './qaap-transcript-streaming-tail-patch';
import { computeTranscriptStreamingMarkdownPatch, type TranscriptStreamingFrozenCache } from './qaap-transcript-markdown-worker-stream';

describe('qaap-transcript-markdown-worker-stream', () => {

    it('computeTranscriptStreamingMarkdownPatch returns undefined on identical lengths', () => {
        const content = `${'Closed.\n\n'.repeat(8)}Tail`;
        const stable = computeTranscriptStreamingMarkdownPatch(content, -1, -1, md => md)?.stableLength ?? 0;
        const again = computeTranscriptStreamingMarkdownPatch(
            content,
            stable,
            content.length,
            md => `<p>${md.length}</p>`,
        );
        expect(again).to.equal(undefined);
    });

    it('computeTranscriptStreamingMarkdownPatch re-renders only the tail when stable boundary is unchanged', () => {
        const prefix = `${'Stable block.\n\n'.repeat(12)}Tail `;
        const first = computeTranscriptStreamingMarkdownPatch(prefix + 'one', -1, -1, md => `<span>${md}</span>`);
        expect(first).to.not.equal(undefined);
        const second = computeTranscriptStreamingMarkdownPatch(
            prefix + 'one-two',
            first!.stableLength,
            prefix.length + 3,
            md => `<span>${md}</span>`,
        );
        expect(second?.frozenHtml).to.equal(undefined);
        expect(second?.tailHtml).to.contain('one-two');
    });

    it('parses only the new frozen segment when a matching frozenCache is supplied (O(n) accumulation)', () => {
        const blockA = 'Alpha block.\n\n';
        const blockB = 'Beta block.\n\n';
        // First frozen boundary sits after blockA.
        const first = computeTranscriptStreamingMarkdownPatch(`${blockA}tail`, -1, -1, md => `[${md}]`);
        expect(first?.frozenHtml).to.equal(`[${blockA}]`);
        expect(first?.nextFrozenCache).to.deep.equal({ stableLength: blockA.length, frozenHtml: `[${blockA}]` });

        // Boundary advances past blockB; with the cache, renderHtml must only see the new segment.
        const seen: string[] = [];
        const second = computeTranscriptStreamingMarkdownPatch(
            `${blockA}${blockB}tail2`,
            first!.stableLength,
            `${blockA}tail`.length,
            md => {
                seen.push(md);
                return `[${md}]`;
            },
            first!.nextFrozenCache,
        );
        // The frozen segment passed to renderHtml is ONLY blockB, not blockA+blockB.
        expect(seen).to.include(blockB);
        expect(seen).to.not.include(`${blockA}${blockB}`);
        expect(second?.frozenHtmlAppend).to.equal(`[${blockB}]`);
        // Accumulated frozen HTML equals cached prefix + new segment render.
        expect(second?.frozenHtml).to.equal(`[${blockA}][${blockB}]`);
        expect(second?.nextFrozenCache?.stableLength).to.equal(`${blockA}${blockB}`.length);
    });

    it('falls back to a full prefix render when the cache boundary does not match previousStableLength', () => {
        const blockA = 'Alpha block.\n\n';
        const blockB = 'Beta block.\n\n';
        const seen: string[] = [];
        const patch = computeTranscriptStreamingMarkdownPatch(
            `${blockA}${blockB}tail`,
            -1,
            -1,
            md => {
                seen.push(md);
                return `[${md}]`;
            },
            // Stale cache from a boundary that no longer matches previousStableLength (-1).
            { stableLength: blockA.length, frozenHtml: 'STALE' },
        );
        // Mismatch → full prefix render, never trusts the stale cached HTML.
        expect(patch?.frozenHtml).to.equal(`[${blockA}${blockB}]`);
        expect(seen).to.include(`${blockA}${blockB}`);
    });

    describe('incremental tail streaming (O(n) lists, tables, blockquotes, code fences)', () => {
        let disableJSDOM: (() => void) | undefined;
        let md: ReturnType<typeof markdownit>;
        let renderSanitized: (src: string) => string;

        before(() => {
            disableJSDOM = enableJSDOM();
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const createDOMPurify = require('dompurify') as (win: Window) => { sanitize(html: string, opts?: object): string };
            const DOMPurify = createDOMPurify(window);
            md = markdownit({ linkify: true });
            renderSanitized = (src: string): string => DOMPurify.sanitize(md.render(src), { ALLOW_UNKNOWN_PROTOCOLS: true });
        });

        after(() => {
            disableJSDOM?.();
        });

        function streamToEnd(text: string, chunkSize: number): {
            host: HTMLElement;
            lastTailHtml: string;
            maxRenderedLen: number;
            finalSettled: boolean;
        } {
            let prevStable = -1;
            let prevTotal = -1;
            let frozenCache: TranscriptStreamingFrozenCache | undefined;
            let maxRenderedLen = 0;
            let lastTailHtml = '';
            const host = document.createElement('div');

            const countedRender = (src: string): string => {
                if (src.length > maxRenderedLen) {
                    maxRenderedLen = src.length;
                }
                return renderSanitized(src);
            };

            for (let end = chunkSize; end <= text.length; end += chunkSize) {
                const slice = text.slice(0, end);
                const patch = computeTranscriptStreamingMarkdownPatch(
                    slice, prevStable, prevTotal, countedRender, frozenCache,
                );
                if (patch) {
                    frozenCache = patch.nextFrozenCache ?? frozenCache;
                    prevStable = patch.stableLength;
                    prevTotal = patch.totalLength;
                    lastTailHtml = patch.tailHtml;
                    applyStreamingMarkdownHtmlPatch(host, patch, patchTranscriptStreamingTailHtml);
                }
            }
            // Final full chunk
            const finalPatch = computeTranscriptStreamingMarkdownPatch(
                text, prevStable, prevTotal, countedRender, frozenCache,
            );
            if (finalPatch) {
                lastTailHtml = finalPatch.tailHtml;
                applyStreamingMarkdownHtmlPatch(host, finalPatch, patchTranscriptStreamingTailHtml);
            }
            const finalSettled = settleStreamingMarkdownBlocks(host, renderSanitized(text));
            return { host, lastTailHtml, maxRenderedLen, finalSettled };
        }

        it('streams a long loose unordered list matching full render and retaining DOM on settle', () => {
            const text = Array.from({ length: 40 }, (_, i) => `- **Item ${i + 1}**: explanation with \`fn_${i}()\`.\n\n`).join('');
            const res = streamToEnd(text, 80);
            expect(res.lastTailHtml).to.equal(renderSanitized(text));
            expect(res.finalSettled).to.equal(true);
            expect(res.maxRenderedLen).to.be.lessThan(text.length);
            expect(res.host.querySelectorAll('ul')).to.have.length(1);
            expect(res.host.querySelectorAll('li')).to.have.length(40);
        });

        it('streams a long ordered list preserving <ol start="..."> numbering', () => {
            const text = Array.from({ length: 30 }, (_, i) => `${i + 5}. Step **${i + 5}** details.\n\n`).join('');
            const res = streamToEnd(text, 60);
            expect(res.lastTailHtml).to.equal(renderSanitized(text));
            expect(res.finalSettled).to.equal(true);
            const ols = res.host.querySelectorAll('ol');
            expect(ols).to.have.length(1);
            expect(ols[0].getAttribute('start')).to.equal('5');
            expect(res.host.querySelectorAll('li')).to.have.length(30);
        });

        it('streams a 300-row table in a single <table><thead>/<tbody> matching full render', () => {
            const header = '| ID | Module | Time |\n| --- | --- | --- |\n';
            const rows = Array.from({ length: 300 }, (_, i) => `| ${i} | \`mod-${i}.ts\` | ${(i * 1.1).toFixed(1)} |\n`).join('');
            const text = header + rows;
            const res = streamToEnd(text, 400);
            expect(res.lastTailHtml).to.equal(renderSanitized(text));
            expect(res.finalSettled).to.equal(true);
            expect(res.host.querySelectorAll('table')).to.have.length(1);
            expect(res.host.querySelectorAll('tbody tr')).to.have.length(300);
            expect(res.maxRenderedLen).to.be.lessThan(text.length * 0.25);
        });

        it('streams sibling blockquotes and nested blockquotes accurately', () => {
            const siblingQuotes = Array.from({ length: 15 }, (_, i) => `> Quoted paragraph ${i + 1} with **emphasis** and \`code_${i}\`.\n\n`).join('');
            const sibRes = streamToEnd(siblingQuotes, 90);
            expect(sibRes.lastTailHtml).to.equal(renderSanitized(siblingQuotes));
            expect(sibRes.finalSettled).to.equal(true);
            expect(sibRes.host.querySelectorAll('blockquote')).to.have.length(15);

            const nestedQuote = Array.from({ length: 12 }, (_, i) => `> Outer ${i + 1}\n>\n> > Nested ${i + 1} text.\n>\n`).join('') + '> End.';
            const nestRes = streamToEnd(nestedQuote, 50);
            expect(nestRes.lastTailHtml).to.equal(renderSanitized(nestedQuote));
            expect(nestRes.finalSettled).to.equal(true);
            expect(nestRes.host.querySelectorAll('blockquote').length).to.be.greaterThan(1);
        });

        it('streams long ```ts and ~~~python code fences and closes cleanly at turn end', () => {
            const tsFence = '```typescript\n'
                + Array.from({ length: 80 }, (_, i) => `export const val_${i}: number = ${i};\n`).join('')
                + '```\n';
            const tsRes = streamToEnd(tsFence, 150);
            expect(tsRes.lastTailHtml).to.equal(renderSanitized(tsFence));
            expect(tsRes.finalSettled).to.equal(true);
            expect(tsRes.host.querySelector('code.language-typescript')).to.not.equal(null);

            const tildeFence = '~~~python\n'
                + Array.from({ length: 60 }, (_, i) => `def fn_${i}(x):\n    return x + ${i}\n`).join('')
                + '~~~\n';
            const tildeRes = streamToEnd(tildeFence, 150);
            expect(tildeRes.lastTailHtml).to.equal(renderSanitized(tildeFence));
            expect(tildeRes.finalSettled).to.equal(true);
            expect(tildeRes.host.querySelector('code.language-python')).to.not.equal(null);
        });

        it('sanitizes XSS payloads across every incremental streaming block type', () => {
            const xssSamples = [
                Array.from({ length: 12 }, (_, i) => `- Item ${i} <script>alert(${i})</script> <img src=x onerror="evil()"> [click](javascript:alert(1))\n\n`).join(''),
                '| Col |\n| --- |\n' + Array.from({ length: 12 }, (_, i) => `| <img src=x onerror=alert(${i})> <script>bad()</script> |\n`).join(''),
                Array.from({ length: 12 }, (_, i) => `> Quote ${i} <script>alert(${i})</script> <a href="javascript:void(0)">x</a>\n\n`).join(''),
                '```html\n' + Array.from({ length: 40 }, (_, i) => `<script>alert(${i})</script>\n`).join('') + '```\n',
            ];
            for (const sample of xssSamples) {
                const res = streamToEnd(sample, 100);
                expect(res.host.querySelectorAll('script, iframe, object, embed, [onerror], [onload], [onclick], a[href^="javascript:"]')).to.have.length(0);
                expect(res.finalSettled).to.equal(true);
            }
        });
    });
});
