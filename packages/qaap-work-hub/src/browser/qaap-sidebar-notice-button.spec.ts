// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import type { QaapSidebarNotice } from '@theia/qaap-shared-core/lib/common/qaap-sidebar-notice';
import {
    QaapSidebarNoticeContribution,
    QaapSidebarNoticeDismissStore,
    QaapSidebarNoticeService,
} from '@theia/qaap-shared-core/lib/browser/qaap-sidebar-notice-service';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileWorkHubSessionsSidebar } from './mobile-work-hub-sessions-sidebar';
import { QaapSidebarNoticeButton } from './qaap-sidebar-notice-button';

disableImportJSDOM();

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
    ownsNotice(): boolean {
        return true;
    }
    getNotices(): readonly QaapSidebarNotice[] {
        return this.notices;
    }
    set(notices: QaapSidebarNotice[]): void {
        this.notices = notices;
        this.emitter.fire();
    }
}

const warning = (id: string, run?: () => void): QaapSidebarNotice => ({
    id, severity: 'warning', title: `${id} title`, description: `${id} description`,
    ...(run ? { action: { label: 'Do it', run } } : {}),
});
const error = (id: string): QaapSidebarNotice => ({ id, severity: 'error', title: `${id} title`, description: `${id} description` });

function createService(source: FakeSource): QaapSidebarNoticeService {
    const service = new QaapSidebarNoticeService();
    Object.assign(service, { store: new MemoryStore(), contributions: { getContributions: () => [source] } });
    (service as unknown as { init(): void }).init();
    return service;
}

describe('QaapSidebarNoticeButton', () => {

    useSuiteJSDOM();

    let source: FakeSource;
    let service: QaapSidebarNoticeService;
    let notices: QaapSidebarNoticeButton;

    beforeEach(() => {
        document.body.innerHTML = '';
        source = new FakeSource();
        service = createService(source);
        notices = new QaapSidebarNoticeButton(service);
        document.body.append(notices.button);
    });

    afterEach(() => {
        notices.dispose();
        delete (window as unknown as { matchMedia?: unknown }).matchMedia;
    });

    const popover = (): HTMLElement | null => document.querySelector('.qaap-sidebar-notices');

    it('is hidden without notices and appears with one', () => {
        expect(notices.button.hidden).to.equal(true);
        source.set([warning('a')]);
        expect(notices.button.hidden).to.equal(false);
        expect(notices.button.classList.contains('codicon-warning')).to.equal(true);
        expect(notices.button.getAttribute('aria-label')).to.equal('1 notice');
        expect(notices.button.title).to.equal('1 notice');
        source.set([]);
        expect(notices.button.hidden).to.equal(true);
    });

    it('colours by the most serious notice and counts them in the label', () => {
        source.set([warning('a')]);
        expect(notices.button.classList.contains('theia-mod-warning')).to.equal(true);
        expect(notices.button.classList.contains('theia-mod-error')).to.equal(false);
        source.set([warning('a'), error('b')]);
        expect(notices.button.classList.contains('theia-mod-error')).to.equal(true);
        expect(notices.button.classList.contains('theia-mod-warning')).to.equal(false);
        expect(notices.button.getAttribute('aria-label')).to.equal('2 notices');
    });

    it('opens a dialog with title, description and the optional action of each notice', () => {
        let ran = 0;
        source.set([warning('a', () => { ran++; }), error('b')]);
        notices.button.click();
        const panel = popover()!;
        expect(panel.getAttribute('role')).to.equal('dialog');
        expect(panel.classList.contains('theia-mod-popover')).to.equal(true);
        const labelledBy = panel.getAttribute('aria-labelledby')!;
        expect(document.getElementById(labelledBy)?.textContent).to.equal('Notices');
        expect(notices.button.getAttribute('aria-expanded')).to.equal('true');
        const items = Array.from(panel.querySelectorAll('.qaap-sidebar-notices-item'));
        // Most serious first.
        expect(items.map(item => (item as HTMLElement).dataset.noticeId)).to.deep.equal(['b', 'a']);
        expect(items[1].querySelector('.qaap-sidebar-notices-item-title')?.textContent).to.equal('a title');
        expect(items[1].querySelector('.qaap-sidebar-notices-item-description')?.textContent).to.equal('a description');
        expect(items[0].querySelector('.qaap-sidebar-notices-action')).to.equal(null);
        (items[1].querySelector('.qaap-sidebar-notices-action') as HTMLButtonElement).click();
        return Promise.resolve().then(() => Promise.resolve()).then(() => {
            expect(ran).to.equal(1);
            expect(popover()).to.equal(null);
        });
    });

    it('offers the three dismissals with icons under "Dismiss notice"', () => {
        source.set([warning('a')]);
        notices.button.click();
        const panel = popover()!;
        expect(panel.querySelector('.qaap-sidebar-notices-dismiss-label')?.textContent).to.equal('Dismiss notice');
        const options = Array.from(panel.querySelectorAll<HTMLElement>('.qaap-sidebar-notices-dismiss-option'));
        expect(options.map(option => option.textContent)).to.deep.equal(['Until it clears', 'For 1 hour', 'Until tomorrow']);
        expect(options.map(option => option.querySelector('.codicon')?.className.replace('codicon ', '')))
            .to.deep.equal(['codicon-pass', 'codicon-clock', 'codicon-calendar']);
    });

    it('dismissing the only notice hides the button and closes the popover', () => {
        source.set([warning('a')]);
        notices.button.click();
        (popover()!.querySelector('[data-dismiss-mode="until-cleared"]') as HTMLButtonElement).click();
        expect(popover()).to.equal(null);
        expect(notices.button.hidden).to.equal(true);
        // Still active, still hidden: "until it clears".
        source.set([warning('a')]);
        expect(notices.button.hidden).to.equal(true);
    });

    it('dismissing one of two notices keeps the other in the popover', () => {
        source.set([warning('a'), warning('b')]);
        notices.button.click();
        const first = popover()!.querySelector('[data-notice-id="a"] [data-dismiss-mode="one-hour"]') as HTMLButtonElement;
        first.click();
        const remaining = Array.from(popover()!.querySelectorAll<HTMLElement>('.qaap-sidebar-notices-item')).map(item => item.dataset.noticeId);
        expect(remaining).to.deep.equal(['b']);
        expect(notices.button.getAttribute('aria-label')).to.equal('1 notice');
    });

    it('closes with Escape (focus back on the button) and on an outside click', () => {
        source.set([warning('a')]);
        notices.button.click();
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(popover()).to.equal(null);
        expect(notices.button.getAttribute('aria-expanded')).to.equal('false');
        expect(document.activeElement).to.equal(notices.button);

        notices.button.click();
        expect(popover()).to.not.equal(null);
        document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
        expect(popover()).to.equal(null);
    });

    it('does not close when the click lands inside the popover, and toggles on the button', () => {
        source.set([warning('a')]);
        notices.button.click();
        popover()!.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
        expect(popover()).to.not.equal(null);
        notices.button.click();
        expect(popover()).to.equal(null);
    });

    it('focuses the first control when it opens', () => {
        source.set([warning('a', () => undefined)]);
        notices.button.click();
        expect(document.activeElement?.classList.contains('qaap-sidebar-notices-action')).to.equal(true);
    });

    it('opens as a bottom sheet on a narrow viewport', () => {
        (window as unknown as { matchMedia: (query: string) => { matches: boolean } }).matchMedia = () => ({ matches: true });
        source.set([warning('a')]);
        notices.button.click();
        const root = popover()!;
        expect(root.classList.contains('theia-mod-sheet')).to.equal(true);
        const panel = root.querySelector('.qaap-sidebar-notices-panel')!;
        expect(panel.getAttribute('role')).to.equal('dialog');
        expect(panel.getAttribute('aria-modal')).to.equal('true');
        expect(root.querySelector('.qaap-sidebar-notices-body')).to.not.equal(null);
        (root.querySelector('.qaap-sidebar-notices-backdrop') as HTMLElement).click();
        expect(popover()).to.equal(null);
    });
});

describe('sessions sidebar notices button', () => {

    useSuiteJSDOM();

    before(() => {
        try {
            FrontendApplicationConfigProvider.set({ applicationName: 'Qaap' });
        } catch {
            /* already set by another spec of this run */
        }
    });

    beforeEach(() => {
        document.body.innerHTML = '';
    });

    function createSidebar(withNotices: boolean): { sidebar: MobileWorkHubSessionsSidebar; source: FakeSource } {
        const source = new FakeSource();
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
            ...(withNotices ? { sidebarNotices: createService(source) } : {}),
        });
        document.body.append(sidebar.node);
        return { sidebar, source };
    }

    it('puts the button in the footer between the account and the Issues button, hidden until a notice exists', () => {
        const { sidebar, source } = createSidebar(true);
        const footer = sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-foot') as HTMLElement;
        const classes = Array.from(footer.children).map(child => child.className);
        const noticesIndex = classes.findIndex(name => name.includes('theia-mobile-work-hub-sessions-sidebar-notices-button'));
        expect(noticesIndex).to.be.greaterThan(classes.findIndex(name => name.includes('theia-workbench-account-btn')));
        expect(noticesIndex).to.be.lessThan(classes.findIndex(name => name.includes('theia-mobile-work-hub-sessions-sidebar-issues-button')));
        const button = footer.children[noticesIndex] as HTMLButtonElement;
        expect(button.hidden).to.equal(true);
        source.set([error('disk')]);
        expect(button.hidden).to.equal(false);
        expect(button.classList.contains('theia-mod-error')).to.equal(true);
    });

    function createShownSidebar(): { sidebar: MobileWorkHubSessionsSidebar; source: FakeSource; button: HTMLButtonElement } {
        const source = new FakeSource();
        const sidebar = new MobileWorkHubSessionsSidebar({
            renderSessionList: () => undefined,
            onNewChat: () => undefined,
            onClose: () => undefined,
            isEmbedded: () => true,
            sidebarNotices: createService(source),
        });
        document.body.append(sidebar.node);
        source.set([error('disk')]);
        sidebar.show();
        // The click that opened the sidebar is long gone.
        (sidebar as unknown as { shownAt: number }).shownAt = -1;
        const button = sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-notices-button') as HTMLButtonElement;
        return { sidebar, source, button };
    }

    it('keeps the sidebar open when the click lands inside the notices layer (it lives on document.body)', () => {
        const { sidebar, button } = createShownSidebar();
        button.click();
        const layer = document.querySelector('.qaap-sidebar-notices') as HTMLElement;
        expect(layer).to.not.equal(null);
        expect(layer.parentElement).to.equal(document.body);
        layer.querySelector<HTMLElement>('.qaap-sidebar-notices-dismiss-label')?.click();
        layer.click();
        expect(sidebar.isVisible()).to.equal(true);
        sidebar.hide();
    });

    it('closes only the notices layer on the first Escape and the sidebar on the second', () => {
        const { sidebar, button } = createShownSidebar();
        const escape = (): void => {
            document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        };
        button.click();
        expect(document.querySelector('.qaap-sidebar-notices')).to.not.equal(null);
        escape();
        expect(document.querySelector('.qaap-sidebar-notices')).to.equal(null);
        expect(sidebar.isVisible()).to.equal(true);
        escape();
        expect(sidebar.isVisible()).to.equal(false);
    });

    it('has no notices button when the host gives no notice service', () => {
        const { sidebar } = createSidebar(false);
        expect(sidebar.node.querySelector('.theia-mobile-work-hub-sessions-sidebar-notices-button')).to.equal(null);
    });
});
