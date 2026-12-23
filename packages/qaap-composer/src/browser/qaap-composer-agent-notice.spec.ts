// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import {
    createComposerAgentNotice, dismissQuotaNotice, formatQuotaNotice, formatQuotaTimeLeft, isQuotaNoticeDismissed, syncComposerAgentNoticeShell,
} from './qaap-composer-agent-notice';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('qaap-composer-agent-notice', () => {

    useSuiteJSDOM();

    it('says the time left in its two largest units', () => {
        expect([38 * HOUR, DAY, 3 * HOUR + 20 * MINUTE, 2 * HOUR, 12 * MINUTE, 10].map(formatQuotaTimeLeft))
            .to.deep.equal(['1 d 14 h', '1 d', '3 h 20 min', '2 h', '12 min', '1 min']);
    });

    it('says when the limit resets', () => {
        const now = new Date(2026, 11, 23, 16, 0).getTime();
        expect(formatQuotaNotice(now + 38 * HOUR, now)).to.match(/^Limit resets in 1 d 14 h · .*25/);
        expect(formatQuotaNotice(now + 2 * HOUR, now)).to.match(/^Limit resets in 2 h · .*:00/);
    });

    it('takes the line of the suggestions, and closing it gives the line back for this limit only', () => {
        const shell = document.createElement('div');
        syncComposerAgentNoticeShell(shell);
        expect(shell.classList.contains('theia-mod-has-agent-notice')).to.equal(false);
        let used = 0;
        shell.append(createComposerAgentNotice({
            icon: 'dashboard', text: 'limit', actions: [{ label: 'Use Codex', run: () => { used++; } }],
            bindClick: (button, run) => button.addEventListener('click', run),
            onDismiss: () => dismissQuotaNotice('claude', 1000),
        }));
        syncComposerAgentNoticeShell(shell);
        expect(shell.classList.contains('theia-mod-has-agent-notice')).to.equal(true);
        shell.querySelector<HTMLButtonElement>('.qaap-composer-harness-hint-action')!.click();
        expect(used).to.equal(1);
        shell.querySelector<HTMLButtonElement>('.qaap-composer-harness-hint-close')!.click();
        expect([shell.childElementCount, shell.classList.contains('theia-mod-has-agent-notice')]).to.deep.equal([0, false]);
        expect([isQuotaNoticeDismissed('claude', 1000), isQuotaNoticeDismissed('claude', 2000), isQuotaNoticeDismissed('codex', 1000)])
            .to.deep.equal([true, false, false]);
    });

    it('has no close button when the agent cannot send at all', () => {
        const notice = createComposerAgentNotice({ icon: 'debug-disconnect', text: 'x', actions: [], bindClick: () => undefined });
        expect(notice.querySelector('.qaap-composer-harness-hint-close')).to.equal(null);
    });
});
