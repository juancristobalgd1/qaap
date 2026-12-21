// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import type { QaapSidebarNotice } from '../common/qaap-sidebar-notice';
import { QaapSidebarNoticeContribution, QaapSidebarNoticeDismissStore, QaapSidebarNoticeService } from './qaap-sidebar-notice-service';

class MemoryStore extends QaapSidebarNoticeDismissStore {
    readonly entries = new Map<string, string>();
    protected override storage(): Storage {
        const entries = this.entries;
        return {
            get length(): number { return entries.size; },
            key: (index: number) => [...entries.keys()][index] ?? null,
            getItem: (key: string) => entries.get(key) ?? null,
            setItem: (key: string, value: string) => { entries.set(key, value); },
            removeItem: (key: string) => { entries.delete(key); },
            clear: () => entries.clear(),
        };
    }
}

class FakeSource implements QaapSidebarNoticeContribution {
    notices: QaapSidebarNotice[] = [];
    readonly emitter = new Emitter<void>();
    readonly onDidChange = this.emitter.event;
    ready = true;
    ownsNotice(_id: string): boolean {
        return true;
    }
    isReady(): boolean {
        return this.ready;
    }
    getNotices(): readonly QaapSidebarNotice[] {
        return this.notices;
    }
}

const notice = (id: string, severity: 'warning' | 'error' = 'warning'): QaapSidebarNotice => ({ id, severity, title: id, description: `${id} description` });

describe('QaapSidebarNoticeService', () => {
    let store: MemoryStore;
    let source: FakeSource;
    let clock: number;
    let service: QaapSidebarNoticeService;

    function create(...extra: FakeSource[]): void {
        store = new MemoryStore();
        source = new FakeSource();
        clock = new Date(2026, 11, 21, 10, 0, 0).getTime();
        service = new QaapSidebarNoticeService();
        const sources = [source, ...extra];
        Object.assign(service, {
            store,
            contributions: { getContributions: () => sources },
        });
        (service as unknown as { now(): number }).now = () => clock;
        (service as unknown as { init(): void }).init();
    }

    beforeEach(() => create());

    it('has no notices without sources reporting any', () => {
        expect(service.getNotices()).to.deep.equal([]);
    });

    it('aggregates the sources, errors first, and drops duplicate ids', () => {
        const other = new FakeSource();
        create(other);
        source.notices = [notice('a'), notice('dup')];
        other.notices = [notice('b', 'error'), notice('dup', 'error')];
        expect(service.getNotices().map(item => item.id)).to.deep.equal(['b', 'a', 'dup']);
    });

    it('fires onDidChange when a source changes and when a notice is dismissed', () => {
        let fired = 0;
        service.onDidChange(() => { fired++; });
        source.emitter.fire();
        expect(fired).to.equal(1);
        source.notices = [notice('a')];
        service.dismiss(notice('a'), 'until-cleared');
        expect(fired).to.equal(2);
    });

    it('keeps a notice hidden "until it clears" while it stays active, and shows it when it comes back', () => {
        source.notices = [notice('a')];
        service.dismiss(notice('a'), 'until-cleared');
        expect(service.getNotices()).to.deep.equal([]);
        clock += 3 * 24 * 3600 * 1000;
        expect(service.getNotices()).to.deep.equal([]);
        source.notices = [];
        expect(service.getNotices()).to.deep.equal([]);
        source.notices = [notice('a')];
        expect(service.getNotices().map(item => item.id)).to.deep.equal(['a']);
    });

    it('shows a dismissed notice again when it gets worse', () => {
        source.notices = [notice('disk')];
        service.dismiss(notice('disk'), 'until-cleared');
        source.notices = [notice('disk', 'error')];
        expect(service.getNotices().map(item => item.severity)).to.deep.equal(['error']);
    });

    it('hides "for 1 hour" until the hour passes, even through a clear and return', () => {
        source.notices = [notice('a')];
        service.dismiss(notice('a'), 'one-hour');
        expect(service.getNotices()).to.deep.equal([]);
        source.notices = [];
        service.getNotices();
        source.notices = [notice('a')];
        clock += 59 * 60 * 1000;
        expect(service.getNotices()).to.deep.equal([]);
        clock += 2 * 60 * 1000;
        expect(service.getNotices().map(item => item.id)).to.deep.equal(['a']);
    });

    it('hides "until tomorrow" until the next local midnight', () => {
        source.notices = [notice('a')];
        service.dismiss(notice('a'), 'until-tomorrow');
        clock = new Date(2026, 11, 21, 23, 59, 0).getTime();
        expect(service.getNotices()).to.deep.equal([]);
        clock = new Date(2026, 11, 22, 0, 0, 1).getTime();
        expect(service.getNotices()).to.have.length(1);
    });

    it('dismisses each notice on its own', () => {
        source.notices = [notice('a'), notice('b')];
        service.dismiss(notice('a'), 'until-cleared');
        expect(service.getNotices().map(item => item.id)).to.deep.equal(['b']);
    });

    it('keeps one storage key per notice id and ignores corrupt values', () => {
        source.notices = [notice('a')];
        service.dismiss(notice('a'), 'one-hour');
        expect([...store.entries.keys()]).to.deep.equal(['qaap.sidebarNotice.dismissed.a']);
        store.entries.set('qaap.sidebarNotice.dismissed.a', '{not json');
        expect(service.getNotices().map(item => item.id)).to.deep.equal(['a']);
    });

    it('works without a usable storage', () => {
        const broken = new QaapSidebarNoticeDismissStore();
        (broken as unknown as { storage(): Storage }).storage = () => { throw new Error('blocked'); };
        Object.assign(service, { store: broken });
        source.notices = [notice('a')];
        service.dismiss(notice('a'), 'until-cleared');
        expect(service.getNotices().map(item => item.id)).to.deep.equal(['a']);
    });

    it('tells when the first timed dismissal ends', () => {
        source.notices = [notice('a'), notice('b')];
        expect(service.getNextDismissalExpiry()).to.equal(undefined);
        service.dismiss(notice('a'), 'until-cleared');
        expect(service.getNextDismissalExpiry()).to.equal(undefined);
        service.dismiss(notice('a'), 'until-tomorrow');
        service.dismiss(notice('b'), 'one-hour');
        expect(service.getNextDismissalExpiry()).to.equal(clock + 60 * 60 * 1000);
        clock += 2 * 60 * 60 * 1000;
        expect(service.getNextDismissalExpiry()).to.equal(new Date(2026, 11, 22, 0, 0, 0).getTime());
    });

    it('registers a source for the life of its owner', () => {
        const panelSource = new FakeSource();
        panelSource.notices = [notice('panel')];
        let fired = 0;
        service.onDidChange(() => { fired++; });
        const registration = service.registerSource(panelSource);
        expect(service.getNotices().map(item => item.id)).to.deep.equal(['panel']);
        expect(fired).to.equal(1);
        registration.dispose();
        expect(service.getNotices()).to.deep.equal([]);
        expect(fired).to.equal(2);
    });

    it('keeps an until-cleared dismissal while its source has not read yet (reload)', () => {
        source.notices = [notice('a')];
        service.dismiss(notice('a'), 'until-cleared');
        // After a reload: the polled source answers [] until its first reading.
        source.notices = [];
        source.ready = false;
        expect(service.getNotices()).to.deep.equal([]);
        source.notices = [notice('a')];
        source.ready = true;
        expect(service.getNotices()).to.deep.equal([]);
    });

    it('keeps the dismissal while the source that owns the notice is not registered yet, then forgets it once cleared', () => {
        source.ownsNotice = (id: string) => !id.startsWith('agent-signin:');
        source.notices = [];
        const sign = notice('agent-signin:claude');
        service.dismiss(sign, 'until-cleared');
        service.getNotices();
        expect([...store.entries.keys()]).to.deep.equal(['qaap.sidebarNotice.dismissed.agent-signin:claude']);
        const panel = new FakeSource();
        panel.ownsNotice = (id: string) => id.startsWith('agent-signin:');
        panel.notices = [sign];
        service.registerSource(panel);
        expect(service.getNotices()).to.deep.equal([]);
        panel.notices = [];
        service.getNotices();
        expect([...store.entries.keys()]).to.deep.equal([]);
    });

    it('does not trust a source that throws to say a condition cleared', () => {
        const broken = new FakeSource();
        broken.getNotices = () => { throw new Error('boom'); };
        create(broken);
        source.ownsNotice = () => false;
        service.dismiss(notice('a'), 'until-cleared');
        service.getNotices();
        expect([...store.entries.keys()]).to.have.length(1);
    });

    it('survives a source that throws', () => {
        const broken = new FakeSource();
        broken.getNotices = () => { throw new Error('boom'); };
        create(broken);
        source.notices = [notice('a')];
        expect(service.getNotices().map(item => item.id)).to.deep.equal(['a']);
    });
});
