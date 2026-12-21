// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_SIDEBAR_NOTICE_ONE_HOUR_MS, QaapSidebarNotice, QaapSidebarNotices } from './qaap-sidebar-notice';

const notice = (id: string, severity: 'warning' | 'error'): QaapSidebarNotice => ({ id, severity, title: id, description: id });

describe('QaapSidebarNotices', () => {

    it('sorts errors first and keeps the source order inside a severity', () => {
        const sorted = QaapSidebarNotices.sort([notice('a', 'warning'), notice('b', 'error'), notice('c', 'warning'), notice('d', 'error')]);
        expect(sorted.map(item => item.id)).to.deep.equal(['b', 'd', 'a', 'c']);
    });

    it('finds the worst severity', () => {
        expect(QaapSidebarNotices.worstSeverity([])).to.equal(undefined);
        expect(QaapSidebarNotices.worstSeverity([notice('a', 'warning')])).to.equal('warning');
        expect(QaapSidebarNotices.worstSeverity([notice('a', 'warning'), notice('b', 'error')])).to.equal('error');
    });

    it('ends "until tomorrow" at the next local midnight', () => {
        const now = new Date(2026, 11, 21, 15, 30, 0).getTime();
        const dismissal = QaapSidebarNotices.createDismissal('until-tomorrow', 'warning', now);
        expect(dismissal.until).to.equal(new Date(2026, 11, 22, 0, 0, 0).getTime());
        const justBefore = new Date(2026, 11, 21, 23, 59, 59).getTime();
        expect(QaapSidebarNotices.nextLocalMidnight(justBefore)).to.equal(new Date(2026, 11, 22, 0, 0, 0).getTime());
        const atMidnight = new Date(2026, 11, 22, 0, 0, 0).getTime();
        expect(QaapSidebarNotices.nextLocalMidnight(atMidnight)).to.equal(new Date(2026, 11, 23, 0, 0, 0).getTime());
    });

    it('hides "for 1 hour" until the hour is over', () => {
        const now = 1_000_000;
        const dismissal = QaapSidebarNotices.createDismissal('one-hour', 'warning', now);
        expect(dismissal.until).to.equal(now + QAAP_SIDEBAR_NOTICE_ONE_HOUR_MS);
        expect(QaapSidebarNotices.isHidden(dismissal, notice('a', 'warning'), now + QAAP_SIDEBAR_NOTICE_ONE_HOUR_MS - 1)).to.equal(true);
        expect(QaapSidebarNotices.isHidden(dismissal, notice('a', 'warning'), now + QAAP_SIDEBAR_NOTICE_ONE_HOUR_MS)).to.equal(false);
    });

    it('hides "until it clears" for as long as the notice stays at the same severity', () => {
        const dismissal = QaapSidebarNotices.createDismissal('until-cleared', 'warning', 0);
        expect(QaapSidebarNotices.isHidden(dismissal, notice('a', 'warning'), Number.MAX_SAFE_INTEGER)).to.equal(true);
    });

    it('shows a notice again when it got worse, whatever the dismissal mode', () => {
        for (const mode of ['until-cleared', 'one-hour', 'until-tomorrow'] as const) {
            const dismissal = QaapSidebarNotices.createDismissal(mode, 'warning', 0);
            expect(QaapSidebarNotices.isHidden(dismissal, notice('a', 'error'), 1), mode).to.equal(false);
        }
        const errorDismissal = QaapSidebarNotices.createDismissal('until-cleared', 'error', 0);
        expect(QaapSidebarNotices.isHidden(errorDismissal, notice('a', 'warning'), 1)).to.equal(true);
    });

    it('shows a notice without a dismissal', () => {
        expect(QaapSidebarNotices.isHidden(undefined, notice('a', 'warning'), 0)).to.equal(false);
    });

    it('forgets the dismissal of an inactive notice once it cleared or its time passed', () => {
        expect(QaapSidebarNotices.isObsoleteWhenInactive({ mode: 'until-cleared', severity: 'warning' }, 0)).to.equal(true);
        expect(QaapSidebarNotices.isObsoleteWhenInactive({ mode: 'one-hour', severity: 'warning', until: 100 }, 99)).to.equal(false);
        expect(QaapSidebarNotices.isObsoleteWhenInactive({ mode: 'one-hour', severity: 'warning', until: 100 }, 100)).to.equal(true);
    });

    it('parses only well-formed stored dismissals', () => {
        expect(QaapSidebarNotices.parseDismissal({ mode: 'until-cleared', severity: 'error' })).to.deep.equal({ mode: 'until-cleared', severity: 'error' });
        expect(QaapSidebarNotices.parseDismissal({ mode: 'one-hour', severity: 'warning', until: 5 })).to.deep.equal({ mode: 'one-hour', severity: 'warning', until: 5 });
        expect(QaapSidebarNotices.parseDismissal({ mode: 'one-hour', severity: 'warning' })).to.equal(undefined);
        expect(QaapSidebarNotices.parseDismissal({ mode: 'forever', severity: 'warning' })).to.equal(undefined);
        expect(QaapSidebarNotices.parseDismissal({ mode: 'until-cleared', severity: 'info' })).to.equal(undefined);
        expect(QaapSidebarNotices.parseDismissal('x')).to.equal(undefined);
        expect(QaapSidebarNotices.parseDismissal(undefined)).to.equal(undefined);
    });
});
