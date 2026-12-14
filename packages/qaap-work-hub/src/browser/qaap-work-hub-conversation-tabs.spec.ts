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

    it('pins tabs to the left, keeps them through close others / close to the right and the cap, and unpins them', () => {
        const model = new QaapConversationTabsModel(4);
        model.syncActive('c1');
        model.syncActive('c2');
        model.syncActive('c3');
        expect(model.setPinned('conversation:c3', true)).to.equal(true);
        expect(keys(model)).to.deep.equal(['conversation:c3', 'conversation:c1', 'conversation:c2']);
        expect(model.isPinned('conversation:c3')).to.equal(true);
        // A tab opened next to the pinned active one goes after the pinned block, never inside it.
        model.syncActive('c4');
        expect(keys(model)).to.deep.equal(['conversation:c3', 'conversation:c4', 'conversation:c1', 'conversation:c2']);
        // Over the cap the leftmost unpinned, inactive tab goes, not the pinned one.
        model.syncActive('c5');
        expect(keys(model)).to.not.include('conversation:c4');
        expect(keys(model)[0]).to.equal('conversation:c3');
        expect(model.countClosableOthers('conversation:c5')).to.equal(2);
        const others = model.closeOthers('conversation:c5');
        expect(others.closed.map(qaapConversationTabKey).sort()).to.deep.equal(['conversation:c1', 'conversation:c2']);
        expect(others.activeChanged).to.equal(false);
        expect(keys(model)).to.deep.equal(['conversation:c3', 'conversation:c5']);
        expect(model.setPinned('conversation:c3', false)).to.equal(true);
        expect(model.setPinned('conversation:c3', false)).to.equal(false);
        expect(keys(model)).to.deep.equal(['conversation:c3', 'conversation:c5']);
    });

    it('closes the tabs to the right of one and makes it active when the active tab went', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        model.syncActive('c3');
        expect(keys(model)).to.deep.equal(['conversation:c1', 'conversation:c2', 'conversation:c3']);
        expect(model.countClosableToRight('conversation:c1')).to.equal(2);
        expect(model.countClosableToRight('conversation:c3')).to.equal(0);
        const result = model.closeToRight('conversation:c1');
        expect(result.activeChanged).to.equal(true);
        expect(keys(model)).to.deep.equal(['conversation:c1']);
        expect(model.active).to.equal('conversation:c1');
    });

    it('reopens the most recently closed conversation where it was, skipping deleted or already open ones', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        model.syncActive('c3');
        model.close('conversation:c2');
        model.close('conversation:c3');
        const deleted = new Set(['c3']);
        expect(model.canReopenClosed(id => !deleted.has(id))).to.equal(true);
        expect(model.reopenClosed(id => !deleted.has(id))).to.deep.equal({ kind: 'conversation', id: 'c2' });
        expect(keys(model)).to.deep.equal(['conversation:c1', 'conversation:c2']);
        expect(model.active).to.equal('conversation:c2');
        expect(model.canReopenClosed(id => !deleted.has(id))).to.equal(false);
        expect(model.reopenClosed(id => !deleted.has(id))).to.equal(undefined);
        // A closed New chat tab is not remembered.
        model.openNewTab();
        const fresh = model.tabs.find(tab => tab.kind === 'new')!;
        model.close(qaapConversationTabKey(fresh));
        expect(model.canReopenClosed(() => true)).to.equal(false);
    });

    it('opens a New chat tab or a duplicate right after a given tab, and restores pins and the closed list', () => {
        const model = new QaapConversationTabsModel();
        model.syncActive('c1');
        model.syncActive('c2');
        model.syncActive('c1');
        const added = model.openNewTabAfter('conversation:c1');
        expect(keys(model)).to.deep.equal(['conversation:c1', added, 'conversation:c2']);
        expect(model.active).to.equal(added);
        model.openConversationAfter('conversation:c2', 'copy');
        expect(keys(model)).to.deep.equal(['conversation:c1', added, 'conversation:c2', 'conversation:copy']);
        expect(model.active).to.equal('conversation:copy');
        model.setPinned('conversation:c2', true);
        model.close('conversation:c1');
        const restored = new QaapConversationTabsModel();
        restored.restore(JSON.parse(JSON.stringify(model.toJSON())));
        expect(keys(restored)[0]).to.equal('conversation:c2');
        expect(restored.isPinned('conversation:c2')).to.equal(true);
        expect(restored.canReopenClosed(() => true)).to.equal(true);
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

    it('after a reload reopens the conversation that was active, and holds its tab while it loads', async () => {
        const host = (open: () => string | undefined, opened: string[], deleted = new Set<string>()) => ({
            activeConversationId: open,
            describeConversation: (id: string) => ({ title: id }),
            isConversationDeleted: (id: string) => deleted.has(id),
            openConversation: (id: string) => { opened.push(id); },
            openNewChat: () => undefined,
        });
        // Before the reload: c1 then c2 open, c2 active.
        let before: string | undefined = 'c1';
        const first = new QaapWorkHubConversationTabs(host(() => before, []));
        first.sync();
        before = 'c2';
        first.sync();
        first.dispose();

        // After the reload the transcript is idle: the strip reopens c2 once and keeps it active while it loads.
        let open: string | undefined;
        const opened: string[] = [];
        const strip = new QaapWorkHubConversationTabs(host(() => open, opened));
        strip.sync();
        await Promise.resolve();
        strip.sync();
        expect(opened).to.deep.equal(['c2']);
        expect(strip.node.querySelector<HTMLElement>('.qaap-work-hub-conversation-tab.theia-mod-active')?.dataset.tabKey)
            .to.equal('conversation:c2');
        open = 'c2';
        strip.sync();
        strip.sync();
        expect(opened).to.deep.equal(['c2'], 'reopened only once');
        strip.dispose();

        // Something else already open (a notification deep link): no restore.
        const otherOpened: string[] = [];
        const deepLinked = new QaapWorkHubConversationTabs(host(() => 'c9', otherOpened));
        deepLinked.sync();
        await Promise.resolve();
        expect(otherOpened).to.deep.equal([]);
        deepLinked.dispose();
    });

    it('after a reload skips the restore when the host declines it (URL named another project)', async () => {
        let before: string | undefined = 'c1';
        const first = new QaapWorkHubConversationTabs({
            activeConversationId: () => before,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: () => false,
            openConversation: () => undefined,
            openNewChat: () => undefined,
        });
        first.sync();
        first.dispose();
        before = undefined;
        const opened: string[] = [];
        const asked: string[] = [];
        const strip = new QaapWorkHubConversationTabs({
            activeConversationId: () => undefined,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: () => false,
            openConversation: id => { opened.push(id); },
            shouldRestoreConversation: id => { asked.push(id); return false; },
            openNewChat: () => undefined,
        });
        strip.sync();
        await Promise.resolve();
        strip.sync();
        expect(asked).to.deep.equal(['c1'], 'asked once, then the restore is given up');
        expect(opened).to.deep.equal([]);
        const labels = [...strip.node.querySelectorAll('.qaap-work-hub-conversation-tab')].map(tab => tab.textContent);
        expect(labels).to.include('c1', 'the tab itself stays in the strip');
        strip.dispose();
    });

    it('after a reload waits for the conversation list to know the thread before reopening it', async () => {
        let before: string | undefined = 'late';
        const first = new QaapWorkHubConversationTabs({
            activeConversationId: () => before,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: () => false,
            openConversation: () => undefined,
            openNewChat: () => undefined,
        });
        first.sync();
        first.dispose();
        before = undefined;
        let listLoaded = false;
        const opened: string[] = [];
        const strip = new QaapWorkHubConversationTabs({
            activeConversationId: () => undefined,
            describeConversation: id => listLoaded ? { title: id } : undefined,
            isConversationDeleted: () => false,
            openConversation: id => { opened.push(id); },
            openNewChat: () => undefined,
        });
        strip.sync();
        await Promise.resolve();
        expect(opened).to.deep.equal([], 'not before the list knows it');
        expect(strip.node.querySelector<HTMLElement>('.qaap-work-hub-conversation-tab.theia-mod-active')?.dataset.tabKey)
            .to.equal('conversation:late', 'the tab stays active while waiting');
        listLoaded = true;
        strip.sync();
        await Promise.resolve();
        await Promise.resolve();
        expect(opened).to.deep.equal(['late']);
        strip.dispose();
    });

    it('does not reopen a conversation that was deleted while the page reloaded', async () => {
        let before: string | undefined = 'gone';
        const first = new QaapWorkHubConversationTabs({
            activeConversationId: () => before,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: () => false,
            openConversation: () => undefined,
            openNewChat: () => undefined,
        });
        first.sync();
        first.dispose();
        before = undefined;
        const opened: string[] = [];
        const strip = new QaapWorkHubConversationTabs({
            activeConversationId: () => undefined,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: id => id === 'gone',
            openConversation: id => { opened.push(id); },
            openNewChat: () => undefined,
        });
        strip.sync();
        await Promise.resolve();
        expect(opened).to.deep.equal([]);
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

    it('right click opens the tab menu; its actions pin, close others and reopen, and Escape closes it', () => {
        let open: string | undefined;
        const opened: string[] = [];
        const strip = new QaapWorkHubConversationTabs({
            activeConversationId: () => open,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: () => false,
            openConversation: id => { opened.push(id); open = id; },
            openNewChat: () => undefined,
        });
        for (const id of ['c1', 'c2', 'c3']) {
            open = id;
            strip.sync();
        }
        const tabEl = (key: string): HTMLElement => [...strip.node.querySelectorAll<HTMLElement>('.qaap-work-hub-conversation-tab')]
            .find(el => el.dataset.tabKey === key)!;
        const openMenu = (key: string): HTMLElement => {
            tabEl(key).dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
            return document.querySelector<HTMLElement>('.qaap-work-hub-conversation-tab-menu')!;
        };
        const item = (menu: HTMLElement, label: string): HTMLButtonElement =>
            [...menu.querySelectorAll<HTMLButtonElement>('.qaap-work-hub-conversation-tab-menu-item')].find(button => button.textContent === label)!;

        let menu = openMenu('conversation:c1');
        expect([...menu.querySelectorAll('.qaap-work-hub-conversation-tab-menu-item')].map(button => button.textContent)).to.deep.equal([
            'New tab to the right', 'Duplicate', 'Pin', 'Close tab', 'Close other tabs', 'Close tabs to the right', 'Reopen closed tab',
        ]);
        // Without a duplicate handler a conversation cannot be duplicated; nothing was closed yet.
        expect(item(menu, 'Duplicate').disabled).to.equal(true);
        expect(item(menu, 'Reopen closed tab').disabled).to.equal(true);
        item(menu, 'Pin').click();
        expect(document.querySelector('.qaap-work-hub-conversation-tab-menu')).to.equal(null);
        expect(tabEl('conversation:c1').classList.contains('qaap-mod-pinned')).to.equal(true);

        menu = openMenu('conversation:c2');
        item(menu, 'Close other tabs').click();
        // c3 (active) closed: c2 opens; the pinned c1 stays.
        expect(opened.at(-1)).to.equal('c2');
        expect([...strip.node.querySelectorAll<HTMLElement>('.qaap-work-hub-conversation-tab')].map(el => el.dataset.tabKey))
            .to.deep.equal(['conversation:c1', 'conversation:c2']);

        menu = openMenu('conversation:c2');
        expect(item(menu, 'Unpin')).to.equal(undefined);
        item(menu, 'Reopen closed tab').click();
        expect(opened.at(-1)).to.equal('c3');

        menu = openMenu('conversation:c2');
        menu.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(document.querySelector('.qaap-work-hub-conversation-tab-menu')).to.equal(null);
        strip.dispose();
    });

    it('a long press on touch opens the menu without switching tabs, and duplicate forks next to the tab', async () => {
        let open: string | undefined;
        const opened: string[] = [];
        const strip = new QaapWorkHubConversationTabs({
            activeConversationId: () => open,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: () => false,
            openConversation: id => { opened.push(id); open = id; },
            openNewChat: () => undefined,
            duplicateConversation: async id => `${id}-copy`,
        });
        for (const id of ['c1', 'c2']) {
            open = id;
            strip.sync();
        }
        const c1 = [...strip.node.querySelectorAll<HTMLElement>('.qaap-work-hub-conversation-tab')].find(el => el.dataset.tabKey === 'conversation:c1')!;
        const pointer = (type: string): Event => Object.assign(new window.Event(type, { bubbles: true }), { pointerType: 'touch', button: 0, clientX: 30, clientY: 30 });
        c1.dispatchEvent(pointer('pointerdown'));
        await new Promise(resolve => setTimeout(resolve, 560));
        const menu = document.querySelector<HTMLElement>('.qaap-work-hub-conversation-tab-menu');
        expect(menu).to.not.equal(null);
        c1.dispatchEvent(pointer('pointerup'));
        c1.click();
        expect(opened).to.deep.equal([]);
        const duplicate = [...menu!.querySelectorAll<HTMLButtonElement>('.qaap-work-hub-conversation-tab-menu-item')].find(button => button.textContent === 'Duplicate')!;
        expect(duplicate.disabled).to.equal(false);
        duplicate.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(opened).to.deep.equal(['c1-copy']);
        expect([...strip.node.querySelectorAll<HTMLElement>('.qaap-work-hub-conversation-tab')].map(el => el.dataset.tabKey))
            .to.deep.equal(['conversation:c1', 'conversation:c1-copy', 'conversation:c2']);
        strip.dispose();
    });

    it('runs the keyboard tab actions on the active tab: next, previous, close, reopen and new', () => {
        let open: string | undefined;
        const opened: string[] = [];
        let newChats = 0;
        const strip = new QaapWorkHubConversationTabs({
            activeConversationId: () => open,
            describeConversation: id => ({ title: id }),
            isConversationDeleted: () => false,
            openConversation: id => { opened.push(id); open = id; },
            openNewChat: () => { newChats += 1; },
        });
        for (const id of ['c1', 'c2', 'c3']) {
            open = id;
            strip.sync();
        }
        expect(strip.runAction('next')).to.equal(true);
        expect(opened.at(-1)).to.equal('c1');
        strip.sync();
        expect(strip.runAction('previous')).to.equal(true);
        expect(opened.at(-1)).to.equal('c3');
        strip.sync();
        expect(strip.runAction('close')).to.equal(true);
        expect(opened.at(-1)).to.equal('c2');
        strip.sync();
        expect(strip.runAction('reopen')).to.equal(true);
        expect(opened.at(-1)).to.equal('c3');
        strip.sync();
        expect(strip.runAction('reopen')).to.equal(false);
        expect(strip.runAction('new')).to.equal(true);
        expect(newChats).to.equal(1);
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
