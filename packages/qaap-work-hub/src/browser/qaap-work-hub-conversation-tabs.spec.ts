// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { expect } from 'chai';
import {
    QaapConversationTabsModel,
    QaapWorkHubConversationTabs,
    computeConversationTabsScrollFades,
    qaapConversationTabKey,
} from './qaap-work-hub-conversation-tabs';

describe('QaapConversationTabsModel (Work Hub header tabs)', () => {
    const keys = (model: QaapConversationTabsModel): string[] => model.tabs.map(qaapConversationTabKey);

    it('starts with one New chat tab on the idle composer', () => {
        const model = new QaapConversationTabsModel();
        expect(model.syncActive(undefined)).to.equal(true);
        expect(keys(model)).to.deep.equal(['new']);
        expect(model.active).to.equal('new');
        expect(model.syncActive(undefined)).to.equal(false);
    });

    it('turns the New chat tab into its conversation on the first send', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive(undefined);
        model.syncActive('c1');
        expect(keys(model)).to.deep.equal(['conversation:c1']);
        expect(model.active).to.equal('conversation:c1');
    });

    it('opens another conversation in a new tab next to the active one, and refocuses an open one', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        model.syncActive('c1');
        model.syncActive('c3');
        expect(keys(model)).to.deep.equal(['conversation:c1', 'conversation:c3', 'conversation:c2']);
        expect(model.active).to.equal('conversation:c3');
    });

    it('keeps an existing New chat tab when syncActive returns to idle', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive(undefined);
        model.syncActive('c1');
        model.syncActive(undefined);
        expect(keys(model)).to.deep.equal(['conversation:c1', 'new']);
        expect(model.active).to.equal('new');
    });

    it('openNewTab always opens a fresh New chat tab right next to the active tab, even beside another New chat', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive(undefined);
        const second = model.openNewTab();
        expect(keys(model)).to.deep.equal(['new', second]);
        expect(model.active).to.equal(second);
        // First send replaces only the active New chat tab, leaving the earlier one open.
        model.syncActive('c1');
        expect(keys(model)).to.deep.equal(['new', 'conversation:c1']);
        // Opening another New chat while on c1 inserts it right next to c1 even though "new" already exists.
        const third = model.openNewTab();
        expect(keys(model)).to.deep.equal(['new', 'conversation:c1', third]);
        expect(model.active).to.equal(third);
    });

    it('closing the active tab shows its right neighbour, else the left one, else nothing', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        model.syncActive('c3');
        model.syncActive('c2');
        expect(model.close('conversation:c2')).to.deep.equal({ next: { kind: 'conversation', id: 'c3' }, wasActive: true });
        expect(model.close('conversation:c3')).to.deep.equal({ next: { kind: 'conversation', id: 'c1' }, wasActive: true });
        expect(model.close('conversation:c1')).to.deep.equal({ next: undefined, wasActive: true });
        expect(model.tabs).to.deep.equal([]);
    });

    it('closing a background tab leaves the active one alone', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        expect(model.close('conversation:c1')).to.deep.equal({ wasActive: false });
        expect(model.active).to.equal('conversation:c2');
    });

    it('drops the tab of a deleted conversation', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        expect(model.prune(id => id !== 'c2')).to.equal(true);
        expect(keys(model)).to.deep.equal(['conversation:c1']);
        expect(model.active).to.equal('conversation:c1');
    });

    it('caps the strip by dropping the leftmost tabs that are not active', () => {
        const model = new QaapConversationTabsModel(3);
        for (const id of ['c1', 'c2', 'c3', 'c4']) {
            model.syncActive(id);
        }
        expect(keys(model)).to.deep.equal(['conversation:c2', 'conversation:c3', 'conversation:c4']);
        expect(model.active).to.equal('conversation:c4');
    });

    it('restores a stored strip, dropping malformed and duplicate tabs, and advances new-tab ids', () => {
        const model = new QaapConversationTabsModel();
        model.restore({
            tabs: [{ kind: 'conversation', id: 'c1' }, { kind: 'conversation', id: 'c1' }, { kind: 'conversation' }, { kind: 'new' }, { kind: 'new', id: '2' }, 'junk'],
            active: 'new:2',
        });
        expect(keys(model)).to.deep.equal(['conversation:c1', 'new', 'new:2']);
        expect(model.active).to.equal('new:2');
        const nextNew = model.openNewTab();
        expect(nextNew).to.equal('new:3');
        const fresh = new QaapConversationTabsModel();
        fresh.restore({ tabs: [{ kind: 'conversation', id: 'c9' }], active: 'conversation:gone' });
        expect(fresh.active).to.equal(undefined);
        fresh.restore('not an object');
        expect(keys(fresh)).to.deep.equal(['conversation:c9']);
    });

    it('computes scroll-edge fade visibility for every scroll position', () => {
        expect(computeConversationTabsScrollFades(0, 326, 326)).to.deep.equal({ left: false, right: false });
        expect(computeConversationTabsScrollFades(0, 326, 500)).to.deep.equal({ left: false, right: true });
        expect(computeConversationTabsScrollFades(60, 326, 500)).to.deep.equal({ left: true, right: true });
        expect(computeConversationTabsScrollFades(174, 326, 500)).to.deep.equal({ left: true, right: false });
    });
});

describe('QaapWorkHubConversationTabs (strip)', () => {
    let disableJSDOM: () => void;
    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        window.sessionStorage.clear();
    });
    afterEach(() => disableJSDOM());

    it('opens the surviving tab when the open conversation is deleted elsewhere, and does not bring the deleted one back', () => {
        let open: string | undefined = 'c1';
        const deleted = new Set<string>();
        const opened: string[] = [];
        const strip = new QaapWorkHubConversationTabs({
            activeConversationId: () => open,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: id => deleted.has(id),
            openConversation: id => { opened.push(id); },
            openNewChat: () => undefined,
        });
        strip.sync();
        open = 'c2';
        strip.sync();
        deleted.add('c2');
        // The transcript still shows the deleted thread until the host opens another one.
        strip.sync();
        expect(opened).to.deep.equal(['c1']);
        strip.sync();
        const labels = [...strip.node.querySelectorAll('.qaap-work-hub-conversation-tab')].map(tab => tab.textContent);
        expect(labels).to.deep.equal(['c1']);
        expect(opened).to.deep.equal(['c1']);
        strip.dispose();
    });

    it('clicking "+" opens a new chat tab immediately next to the active tab and holds it while openNewChat resolves', () => {
        let open: string | undefined;
        let newChatCalls = 0;
        const strip = new QaapWorkHubConversationTabs({
            activeConversationId: () => open,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: () => false,
            openConversation: id => { open = id; },
            openNewChat: () => { newChatCalls += 1; },
        });
        strip.sync();
        const plus = strip.node.querySelector<HTMLButtonElement>('.qaap-work-hub-conversation-tabs-new')!;
        // Already on New chat: "+" still opens another New chat tab right beside it.
        plus.click();
        expect(strip.node.querySelectorAll('.qaap-work-hub-conversation-tab').length).to.equal(2);
        expect(newChatCalls).to.equal(1);

        // From a conversation: "+" inserts a New chat tab next to it synchronously, and an intermediate sync does not snap back.
        open = 'c1';
        strip.sync();
        open = 'c2';
        strip.sync();
        open = 'c1';
        strip.sync();
        plus.click();
        // Host hasn't transitioned off c1 yet; intermediate render sync must keep the new tab active.
        strip.sync();
        const tabElements = [...strip.node.querySelectorAll<HTMLElement>('.qaap-work-hub-conversation-tab')];
        const tabKeys = tabElements.map(el => el.dataset.tabKey);
        const activeIndex = tabElements.findIndex(el => el.classList.contains('theia-mod-active'));
        expect(tabKeys[activeIndex - 1]).to.equal('conversation:c1');
        expect(tabKeys[activeIndex]?.startsWith('new:')).to.equal(true);
        expect(tabKeys[activeIndex + 1]).to.equal('conversation:c2');

        // Once openNewChat completes, sync settles cleanly on the new tab.
        open = undefined;
        strip.sync();
        const activeAfter = strip.node.querySelector<HTMLElement>('.qaap-work-hub-conversation-tab.theia-mod-active');
        expect(activeAfter?.dataset.tabKey).to.equal(tabKeys[activeIndex]);
        strip.dispose();
    });

    it('toggles left and right fade classes as the tab list scrolls', () => {
        const strip = new QaapWorkHubConversationTabs({
            activeConversationId: () => undefined,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: () => false,
            openConversation: () => undefined,
            openNewChat: () => undefined,
        });
        strip.sync();
        const list = strip.node.querySelector<HTMLElement>('.qaap-work-hub-conversation-tabs-list')!;
        let scrollLeft = 0;
        Object.defineProperties(list, {
            clientWidth: { configurable: true, get: () => 200 },
            scrollWidth: { configurable: true, get: () => 400 },
            scrollLeft: { configurable: true, get: () => scrollLeft, set: value => { scrollLeft = value; } },
        });
        strip.syncScrollFades();
        expect(list.classList.contains('qaap-mod-fade-left')).to.equal(false);
        expect(list.classList.contains('qaap-mod-fade-right')).to.equal(true);

        scrollLeft = 80;
        list.dispatchEvent(new window.Event('scroll'));
        expect(list.classList.contains('qaap-mod-fade-left')).to.equal(true);
        expect(list.classList.contains('qaap-mod-fade-right')).to.equal(true);

        scrollLeft = 200;
        list.dispatchEvent(new window.Event('scroll'));
        expect(list.classList.contains('qaap-mod-fade-left')).to.equal(true);
        expect(list.classList.contains('qaap-mod-fade-right')).to.equal(false);
        strip.dispose();
    });
});
