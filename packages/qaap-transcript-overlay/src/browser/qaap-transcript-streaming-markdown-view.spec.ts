// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { parseHTML } from 'linkedom';
import {
    applyStreamingMarkdownHtmlPatch,
    settleStreamingMarkdownBlocks,
    TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS,
    updateStreamingPlainPreview,
    patchStreamingMarkdownContent,
    TRANSCRIPT_STREAM_FROZEN_CLASS,
    TRANSCRIPT_STREAM_TAIL_CLASS,
} from './qaap-transcript-streaming-markdown-view';

describe('qaap-transcript-streaming-markdown-view', () => {

    const { document } = parseHTML('<!DOCTYPE html><html><body></body></html>');

    before(() => {
        (globalThis as typeof globalThis & { document: Document }).document = document as unknown as Document;
    });

    it('patchStreamingMarkdownContent mounts frozen and tail containers', () => {
        const host = document.createElement('div');
        const text = `${'Closed paragraph.\n\n'.repeat(30)}Open tail`;
        patchStreamingMarkdownContent(host, text, {
            renderHtml: markdown => `<p data-md="${markdown.length}">${markdown}</p>`,
        });
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)).to.not.equal(null);
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_TAIL_CLASS}`)).to.not.equal(null);
    });

    it('patchStreamingMarkdownContent re-renders only the tail on incremental growth', () => {
        const host = document.createElement('div');
        const prefix = `${'Stable block.\n\n'.repeat(25)}Tail `;
        patchStreamingMarkdownContent(host, `${prefix}one`, {
            renderHtml: markdown => `<span>${markdown}</span>`,
        });
        const frozenHtml = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)?.innerHTML;
        patchStreamingMarkdownContent(host, `${prefix}one-two`, {
            renderHtml: markdown => `<span>${markdown}</span>`,
        });
        expect(host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)?.innerHTML).to.equal(frozenHtml);
        expect(host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_TAIL_CLASS}`)?.textContent).to.contain('one-two');
    });

    it('applyStreamingMarkdownHtmlPatch applies worker HTML without renderHtml', () => {
        const host = document.createElement('div');
        const prefix = `${'Stable block.\n\n'.repeat(25)}Tail `;
        const first = applyStreamingMarkdownHtmlPatch(host, {
            stableLength: prefix.length - 5,
            totalLength: prefix.length + 3,
            frozenHtml: '<p>frozen</p>',
            tailHtml: '<p>tail-one</p>',
        });
        expect(first).to.equal(true);
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)?.innerHTML).to.contain('frozen');
        const frozenHtml = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)?.innerHTML;
        const second = applyStreamingMarkdownHtmlPatch(host, {
            stableLength: prefix.length - 5,
            totalLength: prefix.length + 7,
            tailHtml: '<p>tail-one-two</p>',
        });
        expect(second).to.equal(true);
        expect(host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)?.innerHTML).to.equal(frozenHtml);
        expect(host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_TAIL_CLASS}`)?.innerHTML).to.contain('tail-one-two');
    });

    it('appends a compatible frozen fragment without replacing existing frozen nodes', () => {
        const host = document.createElement('div');
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 10,
            totalLength: 15,
            frozenHtml: '<p>one</p>',
            tailHtml: '<p>tail</p>',
        });
        const frozen = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)!;
        const firstNode = frozen.firstChild;
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 20,
            totalLength: 25,
            frozenHtmlAppend: '<p>two</p>',
            tailHtml: '<p>tail-two</p>',
        });
        expect(frozen.firstChild).to.equal(firstNode);
        expect(frozen.innerHTML).to.equal('<p>one</p><p>two</p>');
    });

    it('retains identical frozen and tail block nodes when the final render settles', () => {
        const host = document.createElement('div');
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 10,
            totalLength: 20,
            frozenHtml: '<p>finished</p>',
            tailHtml: '<p>answer</p>',
        });
        const frozen = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)!;
        const tail = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_TAIL_CLASS}`)!;
        const firstBlock = frozen.firstElementChild;
        const finalBlock = tail.firstElementChild;
        const preview = host.querySelector(`.${TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS}`);
        preview?.remove();
        let mutations = 0;
        for (const container of [frozen, tail]) {
            for (const method of ['append', 'appendChild', 'insertAdjacentHTML', 'insertBefore', 'replaceChildren', 'replaceChild', 'removeChild'] as const) {
                const original = container[method].bind(container) as (...args: never[]) => unknown;
                Object.defineProperty(container, method, {
                    configurable: true,
                    value: (...args: never[]) => {
                        mutations++;
                        return original(...args);
                    },
                });
            }
        }

        const retained = settleStreamingMarkdownBlocks(host, '<p>finished</p><p>answer</p>');
        expect(retained).to.equal(true);
        expect(frozen.firstElementChild).to.equal(firstBlock);
        expect(tail.firstElementChild).to.equal(finalBlock);
        expect(host.textContent).to.equal('finishedanswer');
        expect(mutations).to.equal(0);
    });

    it('does not retain a streaming block when the settled HTML changes it', () => {
        const host = document.createElement('div');
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 10,
            totalLength: 14,
            frozenHtml: '<p>finished</p>',
            tailHtml: '<p>open</p>',
        });
        expect(settleStreamingMarkdownBlocks(host, '<p>finished</p><h2>open</h2>')).to.equal(false);
        expect(host.querySelector('h2')?.textContent).to.equal('open');
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)).to.equal(null);
    });

    it('does not retain corrected text nodes between otherwise identical inline links', () => {
        const host = document.createElement('div');
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 10,
            totalLength: 20,
            frozenHtml: '<p><a href="/one">one</a> old <a href="/two">two</a></p>',
            tailHtml: '',
        });
        expect(settleStreamingMarkdownBlocks(host, '<p><a href="/one">one</a> corrected <a href="/two">two</a></p>')).to.equal(false);
        expect(host.textContent).to.equal('one corrected two');
    });

    it('retains identical text nodes and removes only the stream preview', () => {
        const host = document.createElement('div');
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 10,
            totalLength: 20,
            frozenHtml: '<p>same <a href="/one">one</a></p>',
            tailHtml: '<p>answer</p>',
        });
        updateStreamingPlainPreview(host, 'unformatted suffix', 0);
        const frozen = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_FROZEN_CLASS}`)!;
        const textNode = frozen.querySelector('p')?.childNodes[0];
        expect(settleStreamingMarkdownBlocks(host, '<p>same <a href="/one">one</a></p><p>answer</p>')).to.equal(true);
        expect(frozen.querySelector('p')?.childNodes[0]).to.equal(textNode);
        expect(host.querySelector(`.${TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS}`)).to.equal(null);
    });

    it('rejects unexpected direct nodes and stale preview metadata', () => {
        const host = document.createElement('div');
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: 10,
            totalLength: 20,
            frozenHtml: '<p>same</p>',
            tailHtml: '<p>answer</p>',
        });
        const obsolete = document.createElement('aside');
        obsolete.textContent = 'obsolete metadata';
        host.append(obsolete);
        expect(settleStreamingMarkdownBlocks(host, '<p>same</p><p>answer</p>')).to.equal(false);
        expect(host.textContent).to.equal('sameanswer');
    });

    it('updateStreamingPlainPreview shows full text before worker paint then only the suffix', () => {
        const host = document.createElement('div');
        const formatted = '## Done\n\n';
        const full = `${formatted}Open tail live`;
        updateStreamingPlainPreview(host, full, 0);
        const preview = host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS}`);
        expect(preview?.textContent).to.equal(full);
        applyStreamingMarkdownHtmlPatch(host, {
            stableLength: formatted.length,
            totalLength: formatted.length,
            frozenHtml: '<h2>Done</h2>',
            tailHtml: '',
        });
        updateStreamingPlainPreview(host, full, formatted.length);
        expect(host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS}`)?.textContent).to.equal('Open tail live');
        updateStreamingPlainPreview(host, full, full.length);
        expect(host.querySelector<HTMLElement>(`.${TRANSCRIPT_STREAM_PLAIN_PREVIEW_CLASS}`)?.hidden).to.equal(true);
    });
});
