// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { setTranscriptAgentNotice, syncTranscriptAgentNoticeRow, type TranscriptAgentNotice } from './qaap-transcript-agent-notice';

describe('qaap-transcript-agent-notice', () => {

    useSuiteJSDOM();

    const chatHost = (inner: string): HTMLElement => {
        const host = document.createElement('div');
        host.innerHTML = `<div class="theia-mobile-agent-transcript">${inner}</div>`;
        return host;
    };
    const notice = (outOfQuota = true): TranscriptAgentNotice => {
        const element = document.createElement('div');
        element.id = 'notice';
        return { agentId: 'claude', outOfQuota, element };
    };
    const conv = (last?: Partial<QaapAgentMessageDTO>): { id: string; agentId: string; messages: QaapAgentMessageDTO[] } => ({
        id: 'c1', agentId: 'claude',
        messages: last ? [{ id: 'm1', role: 'agent', content: '', createdAt: 0, ...last }] : [],
    });
    const ids = (parent: Element): string[] => [...parent.children].map(child => child.id);

    afterEach(() => setTranscriptAgentNotice(undefined, 'c1', undefined, undefined));

    it('goes under the welcome of an empty chat', () => {
        const host = chatHost('<section class="theia-mobile-agent-transcript-empty-welcome"><h2 id="title"></h2></section>');
        setTranscriptAgentNotice(host, 'c1', undefined, notice());
        expect(ids(host.querySelector('section')!)).to.deep.equal(['title', 'notice']);
    });

    it('stays after the last message, before the pending switch and the live status, with the same node', () => {
        const host = chatHost('<div id="m1"></div>'
            + '<div id="pending" class="theia-mobile-agent-transcript-harness-switch theia-mod-pending"></div>'
            + '<div id="live" class="theia-mobile-agent-live-status"></div>');
        const shown = notice();
        setTranscriptAgentNotice(host, 'c1', conv({}), shown);
        const scroller = host.firstElementChild!;
        expect(ids(scroller)).to.deep.equal(['m1', 'notice', 'pending', 'live']);
        // A render that drops the row, or appends a message after it, puts the same node back at the end.
        const added = document.createElement('div');
        added.id = 'm2';
        scroller.insertBefore(added, scroller.querySelector('#pending'));
        syncTranscriptAgentNoticeRow(host, 'c1', conv({}));
        expect(ids(scroller)).to.deep.equal(['m1', 'm2', 'notice', 'pending', 'live']);
        expect(scroller.querySelector('#notice')).to.equal(shown.element);
    });

    it('goes away when the agent works again, and never shows in another conversation', () => {
        const host = chatHost('<div id="m1"></div>');
        setTranscriptAgentNotice(host, 'c1', conv({}), notice());
        syncTranscriptAgentNoticeRow(host, 'c2', undefined);
        expect(host.querySelector('#notice')).to.equal(null);
        syncTranscriptAgentNoticeRow(host, 'c1', conv({}));
        expect(host.querySelector('#notice')).not.to.equal(null);
        setTranscriptAgentNotice(host, 'c1', conv({}), undefined);
        expect(host.querySelector('#notice')).to.equal(null);
    });

    it('does not repeat a quota failure the turn above already explains, unless another agent failed', () => {
        const host = chatHost('<div id="m1"></div>');
        setTranscriptAgentNotice(host, 'c1', conv({ error: 'limit' }), notice());
        expect(host.querySelector('#notice')).to.equal(null);
        syncTranscriptAgentNoticeRow(host, 'c1', conv({ error: 'limit', turnAgentId: 'codex' }));
        expect(host.querySelector('#notice')).not.to.equal(null);
        setTranscriptAgentNotice(host, 'c1', conv({ error: 'limit' }), notice(false));
        expect(host.querySelector('#notice')).not.to.equal(null);
    });
});
