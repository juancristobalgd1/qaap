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
import {
    applyStreamingMarkdownHtmlPatch,
    TRANSCRIPT_STREAM_TAIL_CLASS,
} from '@theia/qaap-transcript-overlay/lib/browser/qaap-transcript-streaming-markdown-view';
import {
    enhanceTranscriptMarkdownRichContent,
    patchTranscriptMarkdownCodeBlockCard,
    TRANSCRIPT_CODE_BLOCK_CARD_CLASS,
} from './qaap-transcript-rich-content-ui';
import { patchTranscriptStreamingTailHtml } from './qaap-transcript-streaming-tail-patch';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('patchTranscriptStreamingTailHtml', () => {

    useSuiteJSDOM();

    const md = markdownit();

    /** One streaming tick as the main thread runs it: apply the tail HTML, then enhance. */
    function tick(tail: HTMLElement, markdown: string): ReturnType<typeof patchTranscriptStreamingTailHtml> {
        const result = patchTranscriptStreamingTailHtml(tail, md.render(markdown));
        enhanceTranscriptMarkdownRichContent(tail);
        return result;
    }

    /** What a fresh `innerHTML` + enhance of the same markdown produces, ignoring inter-block whitespace. */
    function freshTailHtml(markdown: string): string {
        const reference = document.createElement('div');
        reference.innerHTML = md.render(markdown);
        enhanceTranscriptMarkdownRichContent(reference);
        return normalize(reference.innerHTML);
    }

    function normalize(html: string): string {
        return html.replace(/>\s+</g, '><').trim();
    }

    function createTail(): HTMLElement {
        const tail = document.createElement('div');
        tail.className = TRANSCRIPT_STREAM_TAIL_CLASS;
        document.body.append(tail);
        return tail;
    }

    function codeRows(card: Element): HTMLElement[] {
        return Array.from(card.querySelectorAll<HTMLElement>('.theia-mobile-agent-code-line'));
    }

    it('fully resets the tail on the first tick', () => {
        const tail = createTail();
        const result = tick(tail, 'Hello **world**');
        expect(result.fullReset).to.equal(true);
        expect(normalize(tail.innerHTML)).to.equal(freshTailHtml('Hello **world**'));
    });

    it('keeps the DOM of blocks whose HTML did not change and replaces only the growing one', () => {
        const tail = createTail();
        tick(tail, 'Intro paragraph.\n- first item');
        const intro = tail.children[0];
        const list = tail.children[1];
        const result = tick(tail, 'Intro paragraph.\n- first item\n- second item');
        expect(result).to.deep.equal({ reused: 1, codePatched: 0, replaced: 1, fullReset: false });
        expect(tail.children[0]).to.equal(intro);
        expect(tail.children[1]).to.not.equal(list);
        expect(normalize(tail.innerHTML)).to.equal(freshTailHtml('Intro paragraph.\n- first item\n- second item'));
    });

    it('grows a streaming code fence inside the existing card, keeping finished line rows', () => {
        const tail = createTail();
        const first = '```ts\nconst a = 1;\nconst b';
        tick(tail, first);
        expect(tail.querySelectorAll(`.${TRANSCRIPT_CODE_BLOCK_CARD_CLASS}`)).to.have.length(1);
        const card = tail.querySelector(`.${TRANSCRIPT_CODE_BLOCK_CARD_CLASS}`)!;
        const [firstRow] = codeRows(card);

        const second = '```ts\nconst a = 1;\nconst b = 2;\nconst c = 3;';
        const result = tick(tail, second);
        expect(result).to.deep.equal({ reused: 0, codePatched: 1, replaced: 0, fullReset: false });
        expect(tail.querySelector(`.${TRANSCRIPT_CODE_BLOCK_CARD_CLASS}`)).to.equal(card);
        const rows = codeRows(card);
        expect(rows).to.have.length(3);
        expect(rows[0]).to.equal(firstRow);
        expect(normalize(tail.innerHTML)).to.equal(freshTailHtml(second));
    });

    it('matches a fresh render after every tick of a mixed streamed answer', () => {
        const tail = createTail();
        const answer = 'Steps:\n- **one** with `code`\n- two\n```js\nfunction run(x) {\n  return x * 2;\n}\n```\nDone.';
        for (let end = 3; end <= answer.length; end += 3) {
            const markdown = answer.slice(0, end);
            tick(tail, markdown);
            expect(normalize(tail.innerHTML), `tick ending at ${end}`).to.equal(freshTailHtml(markdown));
        }
    });

    describe('long lists and tables', () => {

        const item = (index: number): string => `- **Item ${index}** keeps \`code_${index}\``;
        const looseItem = (index: number): string => `${index}. Step ${index}\n\n    > quote ${index}\n`;
        const row = (index: number): string => `| file-${index} | **updated** | \`c${index}\` |`;
        const lines = (count: number, line: (index: number) => string): string => Array.from({ length: count }, (_, index) => line(index + 1)).join('\n');
        const shapes: ReadonlyArray<readonly [string, (count: number) => string, string]> = [
            ['a list', count => lines(count, item), 'li'],
            ['a loose ordered list', count => lines(count, looseItem), 'ol > li'],
            ['a table', count => `| File | Change | Note |\n| --- | --- | --- |\n${lines(count, row)}`, 'tbody tr'],
        ];

        for (const [name, build, rowSelector] of shapes) {
            it(`keeps the finished rows of ${name} mounted while it grows`, () => {
                const tail = createTail();
                tick(tail, build(30));
                tick(tail, build(31));
                const before = Array.from(tail.querySelectorAll(rowSelector));
                const observer = new window.MutationObserver(() => { });
                observer.observe(tail, { childList: true, subtree: true });
                const result = tick(tail, build(32));
                const added = observer.takeRecords().reduce((sum, record) => sum + record.addedNodes.length, 0);
                observer.disconnect();
                expect(result).to.deep.equal({ reused: 0, codePatched: 0, rowsPatched: 1, replaced: 0, fullReset: false });
                expect(tail.querySelectorAll(rowSelector)).to.have.length(32);
                expect(Array.from(tail.querySelectorAll(rowSelector)).slice(0, 30)).to.deep.equal(before.slice(0, 30));
                expect(added).to.be.lessThan(12);
                expect(blockMarkup(tail)).to.deep.equal(freshMarkup(build(32)));
            });
        }

        it('matches a fresh render, whitespace included, after every tick of a long answer', () => {
            for (const [name, build] of shapes) {
                const tail = createTail();
                const answer = `${build(24)}\n\nDone.`;
                for (let end = Math.floor(answer.length / 2); end <= answer.length + 4; end += 5) {
                    tick(tail, answer.slice(0, end));
                    expect(blockMarkup(tail), `${name}, tick ending at ${end}`).to.deep.equal(freshMarkup(answer.slice(0, end)));
                }
            }
        });

        it('replaces the rows an edit changed in the middle, and the whole block when its head changed', () => {
            const tail = createTail();
            const table = (head: string, changed: number): string => `| ${head} | B | C |\n| --- | --- | --- |\n${lines(20, index => index === changed ? '| x | y | z |' : row(index))}`;
            tick(tail, table('A', 0));
            tick(tail, table('A', 20));
            expect(tick(tail, table('A', 7)).rowsPatched).to.equal(1);
            expect(blockMarkup(tail)).to.deep.equal(freshMarkup(table('A', 7)));
            expect(tick(tail, table('Z', 7)).replaced).to.equal(1);
            expect(blockMarkup(tail)).to.deep.equal(freshMarkup(table('Z', 7)));
        });

        it('replaces the block when something else changed its rows', () => {
            const tail = createTail();
            tick(tail, lines(20, item));
            tick(tail, lines(21, item));
            tail.querySelector('ul')!.append(document.createElement('li'));
            expect(tick(tail, lines(22, item)).replaced).to.equal(1);
            expect(blockMarkup(tail)).to.deep.equal(freshMarkup(lines(22, item)));
        });

        /** The exact markup of a fresh render: settling compares the mounted nodes with it one by one. */
        function freshMarkup(markdown: string): string[] {
            const reference = document.createElement('div');
            reference.innerHTML = md.render(markdown);
            enhanceTranscriptMarkdownRichContent(reference);
            return blockMarkup(reference);
        }

        function blockMarkup(host: HTMLElement): string[] {
            return Array.from(host.children, block => block.outerHTML);
        }
    });

    it('falls back to a full reset when a foreign element sits in the tail', () => {
        const tail = createTail();
        tick(tail, 'First paragraph.\nstill open');
        const chip = document.createElement('div');
        chip.className = 'foreign-chip';
        tail.append(chip);
        const result = tick(tail, 'First paragraph.\nstill open, longer');
        expect(result.fullReset).to.equal(true);
        expect(tail.querySelectorAll('.foreign-chip')).to.have.length(0);
    });

    it('removes blocks that disappear from the tail', () => {
        const tail = createTail();
        tick(tail, 'Para one.\n- item');
        const result = tick(tail, 'Para one.');
        expect(result.fullReset).to.equal(false);
        expect(tail.children).to.have.length(1);
        expect(normalize(tail.innerHTML)).to.equal(freshTailHtml('Para one.'));
    });

    it('is the tail applier applyStreamingMarkdownHtmlPatch uses when given', () => {
        const host = document.createElement('div');
        applyStreamingMarkdownHtmlPatch(host, { stableLength: 0, totalLength: 8, tailHtml: '<p>a</p>' }, patchTranscriptStreamingTailHtml);
        const tail = host.querySelector<HTMLElement>(`:scope > .${TRANSCRIPT_STREAM_TAIL_CLASS}`)!;
        const paragraph = tail.children[0];
        applyStreamingMarkdownHtmlPatch(host, { stableLength: 0, totalLength: 16, tailHtml: '<p>a</p>\n<p>b</p>' }, patchTranscriptStreamingTailHtml);
        expect(tail.children[0]).to.equal(paragraph);
        expect(tail.children).to.have.length(2);
    });

    it('swaps a streaming qaap-ui code card for its native UI once the fence closes with valid JSON', () => {
        const tail = createTail();
        tick(tail, '```qaap-ui\n{"type":"Badge","props":{"text":"o');
        expect(tail.querySelector('.theia-mobile-agent-json-ui')).to.equal(null);
        expect(tail.querySelector(`.${TRANSCRIPT_CODE_BLOCK_CARD_CLASS}`)).to.not.equal(null);
        tick(tail, '```qaap-ui\n{"type":"Badge","props":{"text":"ok"}}\n```');
        expect(tail.querySelector('.theia-mobile-agent-json-ui .theia-mobile-agent-json-ui-badge')?.textContent).to.equal('ok');
        expect(tail.querySelector(`.${TRANSCRIPT_CODE_BLOCK_CARD_CLASS}`)).to.equal(null);
        tail.remove();
    });

    it('falls back safely for blockquotes containing <pre> or <ul> so <p matching never corrupts markup', () => {
        const tail = createTail();
        const pad = Array.from({ length: 8 }, (_, i) => `> Paragraph ${i + 1} with enough content to exceed the fast path threshold.`).join('\n>\n');
        const first = `${pad}\n>\n> \`\`\`ts\n> const a = 1;\n> \`\`\`\n>\n> - item one`;
        const second = `${pad}\n>\n> \`\`\`ts\n> const a = 1;\n> const b = 2;\n> \`\`\`\n>\n> - item one\n> - item two`;
        patchTranscriptStreamingTailHtml(tail, md.render(first));
        patchTranscriptStreamingTailHtml(tail, md.render(second));
        expect(normalize(tail.innerHTML)).to.equal(normalize(md.render(second)));
        tail.remove();
    });

    it('falls back safely for a <ul> containing a nested <ol> above 512 chars when the nested item updates', () => {
        const tail = createTail();
        const pad = Array.from({ length: 10 }, (_, i) => `- Outer item ${i + 1} with extra streaming text to cross the threshold.`).join('\n');
        const first = `${pad}\n  1. Nested first\n  2. Nested second`;
        const second = `${pad}\n  1. Nested first\n  2. Nested second updated`;
        const firstHtml = md.render(first);
        const secondHtml = md.render(second);
        expect(firstHtml.length).to.be.greaterThan(512);
        patchTranscriptStreamingTailHtml(tail, firstHtml);
        patchTranscriptStreamingTailHtml(tail, secondHtml);
        expect(normalize(tail.innerHTML)).to.equal(normalize(secondHtml));
        tail.remove();
    });

    it('handles sibling blockquotes where the diff falls inside a closing </blockquote> tag', () => {
        const tail = createTail();
        const base = Array.from({ length: 8 }, (_, i) => `> Quoted paragraph ${i + 1} with extra streaming text to stay above threshold.`).join('\n\n');
        const html1 = `${md.render(base)}<blockquote>\n<p>tail one</p>\n</blockquote>\n`;
        // Simulate a diff occurring inside the final </blockquote> tag (e.g. closing tag edited/replaced).
        const html2 = `${md.render(base)}<blockquote>\n<p>tail one</p>\n</blockquote-x>\n`;
        patchTranscriptStreamingTailHtml(tail, html1);
        patchTranscriptStreamingTailHtml(tail, html2);
        const expected = document.createElement('div');
        expected.innerHTML = html2;
        expect(normalize(tail.innerHTML)).to.equal(normalize(expected.innerHTML));
        tail.remove();
    });
});

describe('patchTranscriptMarkdownCodeBlockCard', () => {

    useSuiteJSDOM();

    function enhancedCard(html: string): HTMLElement {
        const host = document.createElement('div');
        host.innerHTML = html;
        enhanceTranscriptMarkdownRichContent(host);
        return host.querySelector<HTMLElement>(`.${TRANSCRIPT_CODE_BLOCK_CARD_CLASS}`)!;
    }

    function pre(html: string): HTMLPreElement {
        const host = document.createElement('div');
        host.innerHTML = html;
        return host.querySelector('pre')!;
    }

    it('refuses another fence language without touching the card', () => {
        const card = enhancedCard('<pre><code class="language-ts">const a = 1;</code></pre>');
        const before = card.innerHTML;
        expect(patchTranscriptMarkdownCodeBlockCard(card, pre('<pre><code class="language-py">x = 1</code></pre>'))).to.equal(false);
        expect(card.innerHTML).to.equal(before);
    });

    it('refuses an empty fence', () => {
        const card = enhancedCard('<pre><code class="language-ts">const a = 1;</code></pre>');
        expect(patchTranscriptMarkdownCodeBlockCard(card, pre('<pre><code class="language-ts">  </code></pre>'))).to.equal(false);
    });

    it('refuses a code view whose inferred language changed as the fence grew', () => {
        // Without a fence hint the language is sniffed from the text: two JSON-ish lines flip it to json.
        const card = enhancedCard('<pre><code>hello</code></pre>');
        expect(patchTranscriptMarkdownCodeBlockCard(card, pre('<pre><code>{\n  "a": 1,\n  "b": 2\n}</code></pre>'))).to.equal(false);
    });

    it('refuses to patch a streaming qaap-ui code card once its JSON parses', () => {
        const card = enhancedCard('<pre><code class="language-qaap-ui">{"type":"Text"</code></pre>');
        const before = card.innerHTML;
        expect(patchTranscriptMarkdownCodeBlockCard(card, pre('<pre><code class="language-qaap-ui">{"type":"Text","props":{"text":"hi"}}</code></pre>'))).to.equal(false);
        expect(card.innerHTML).to.equal(before);
    });
});
