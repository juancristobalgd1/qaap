// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import {
    createMobileVisualToolCard,
    findQaapVisualToolSegments,
    MOBILE_VISUAL_TOOL_CARD_CLASS,
    trackedQaapVisualFrameCount,
} from './mobile-visual-tool-card';

type ToolSegment = Extract<QaapAgentMessageSegmentDTO, { type: 'tool' }>;

const SERVER = 'qaaq_0123456789abcdef';

function visualSegment(extra: Partial<ToolSegment> = {}): ToolSegment {
    return {
        type: 'tool',
        toolUseId: 'tool-1',
        name: `mcp__${SERVER}__html_render`,
        args: JSON.stringify({ html: '<p>Sales</p>', title: 'Sales' }),
        finished: true,
        result: 'Rendered "Sales" in the chat (1 KiB).',
        ...extra,
    };
}

describe('mobile-visual-tool-card', () => {
    useSuiteJSDOM();

    it('finds the html_render segments of a turn, in order, and skips other tools', () => {
        const segments: QaapAgentMessageSegmentDTO[] = [
            { type: 'tool', toolUseId: 'a', name: 'Read', args: '{}', finished: true, result: 'ok' },
            visualSegment({ toolUseId: 'b' }),
            visualSegment({ toolUseId: 'c', name: 'html_render' }),
        ];
        expect(findQaapVisualToolSegments(segments).map(segment => segment.toolUseId)).to.deep.equal(['b', 'c']);
    });

    it('shows a skeleton with the title while the input streams, never a half-rendered iframe', () => {
        const card = createMobileVisualToolCard(visualSegment({ args: '{"html":"<p>Sa', finished: false, result: undefined }));
        expect(card.element.classList.contains(MOBILE_VISUAL_TOOL_CARD_CLASS)).to.equal(true);
        expect(card.element.querySelector(`.${MOBILE_VISUAL_TOOL_CARD_CLASS}-skeleton`)).to.not.equal(null);
        expect(card.element.querySelector('iframe')).to.equal(null);
        card.dispose();
    });

    it('renders a sandboxed srcdoc iframe with scripts only and no same-origin access', () => {
        const card = createMobileVisualToolCard(visualSegment());
        const frame = card.element.querySelector('iframe');
        expect(frame).to.not.equal(null);
        expect(frame!.getAttribute('sandbox')).to.equal('allow-scripts');
        expect(frame!.getAttribute('referrerpolicy')).to.equal('no-referrer');
        expect(frame!.getAttribute('loading')).to.equal('lazy');
        expect(frame!.getAttribute('srcdoc')).to.include('http-equiv="Content-Security-Policy"').and.to.include('<p>Sales</p>');
        expect(card.element.querySelector(`.${MOBILE_VISUAL_TOOL_CARD_CLASS}-title`)!.textContent).to.equal('Sales');
        card.dispose();
    });

    it('shows the error text instead of the iframe when the call failed', () => {
        const card = createMobileVisualToolCard(visualSegment({
            args: JSON.stringify({ html: '' }),
            result: 'html_render needs a non-empty "html" string.',
        }));
        expect(card.element.querySelector('iframe')).to.equal(null);
        expect(card.element.querySelector(`.${MOBILE_VISUAL_TOOL_CARD_CLASS}-error`)!.textContent).to.include('non-empty');
        card.dispose();
    });

    it('keeps the Open full control hidden until a height report is clamped', () => {
        const card = createMobileVisualToolCard(visualSegment());
        const openFull = card.element.querySelector<HTMLButtonElement>(`.${MOBILE_VISUAL_TOOL_CARD_CLASS}-open-full`);
        expect(openFull).to.not.equal(null);
        expect(openFull!.hidden).to.equal(true);
        card.dispose();
    });

    it('ignores height messages that do not come from its own frame', () => {
        const card = createMobileVisualToolCard(visualSegment());
        document.body.append(card.element);
        const frame = card.element.querySelector('iframe')!;
        const before = frame.getAttribute('height');
        window.dispatchEvent(new window.MessageEvent('message', { data: { type: 'qaap-visual-height', height: 777 }, source: null }));
        expect(frame.getAttribute('height')).to.equal(before);
        card.dispose();
        card.element.remove();
    });

    it('tracks no frames once N cards are detached and a message arrives (no per-card listeners)', () => {
        const cards = [1, 2, 3].map(index => createMobileVisualToolCard(visualSegment({ toolUseId: `leak-${index}` })));
        for (const card of cards) {
            document.body.append(card.element);
        }
        expect(trackedQaapVisualFrameCount()).to.equal(3);
        for (const card of cards) {
            card.element.remove();
        }
        window.dispatchEvent(new window.MessageEvent('message', { data: { type: 'qaap-visual-height', height: 300 }, source: null }));
        expect(trackedQaapVisualFrameCount()).to.equal(0);
    });

    it('stops a visual that navigates away on its second load by replacing the frame with a line', () => {
        const card = createMobileVisualToolCard(visualSegment());
        document.body.append(card.element);
        const frame = card.element.querySelector('iframe')!;
        // Inserting the frame fires its first load (the document itself, as in browsers); jsdom 31 does it on append.
        expect(card.element.querySelector('iframe')).to.equal(frame);
        frame.dispatchEvent(new window.Event('load'));
        expect(card.element.querySelector('iframe')).to.equal(null);
        expect(card.element.querySelector(`.${MOBILE_VISUAL_TOOL_CARD_CLASS}-error`)!.textContent).to.include('was stopped');
        card.dispose();
        card.element.remove();
    });

    it('closes the Open full overlay on Escape and leaves no overlay nodes behind', () => {
        const card = createMobileVisualToolCard(visualSegment());
        document.body.append(card.element);
        card.element.querySelector<HTMLButtonElement>(`.${MOBILE_VISUAL_TOOL_CARD_CLASS}-open-full`)!.click();
        const overlay = document.body.querySelector(`.${MOBILE_VISUAL_TOOL_CARD_CLASS}-overlay`)!;
        expect(overlay).to.not.equal(null);
        overlay.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
        expect(document.body.querySelector(`.${MOBILE_VISUAL_TOOL_CARD_CLASS}-overlay`)).to.equal(null);
        card.dispose();
        card.element.remove();
    });
});
