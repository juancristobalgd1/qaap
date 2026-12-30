// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import { useSuiteAnimationFrameStub, useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
// The shell modules touch the DOM while loading; give them one only for the import.
const disableImportJSDOM = enableJSDOM();
import '@theia/core/lib/browser';
import { BoxLayout, BoxPanel, Panel, TabBar, Widget } from '@lumino/widgets';
import { SidePanel } from '@theia/core/lib/browser/shell/side-panel-handler';
import { Emitter } from '@theia/core/lib/common/event';
import { SideTabBar } from '@theia/core/lib/browser/shell/tab-bars';
import { MOBILE_ONE_COLUMN_LAYOUT_CLASS } from '@theia/core/lib/browser/shell/mobile-layout-state';
import { QaapSidePanelHandler } from './qaap-side-panel-handler';
disableImportJSDOM();

const COLLAPSED_CLASS = 'theia-mod-collapsed';

interface FakeTabBar {
    currentIndex: number;
    currentTitle: { owner: Widget } | null | undefined;
    titles: unknown[];
    hidden?: boolean;
    revealed: number[];
    setHidden(hidden: boolean): void;
    revealTab(index: number): void;
}

interface TestableHandler {
    side: 'left' | 'right';
    container: Widget;
    tabBar: FakeTabBar;
    activityBar?: { hidden?: boolean; setHidden(hidden: boolean): void };
    dockPanel: { hidden?: boolean; selected?: Widget; setHidden(hidden: boolean): void; selectWidget(widget: Widget): void };
    additionalViewsMenu: { calls: unknown[]; updateAdditionalViews(sender: unknown, event: unknown): void } | undefined;
    state: { expansion: SidePanel.ExpansionState; empty: boolean; lastPanelSize?: number; pendingUpdate: Promise<void> };
    options: { emptySize: number; initialSizeRatio: number };
    panelSizes: number[];
    relayouts: number;
    refreshes: number;
    createSideBar(): SideTabBar;
    createContainer(): Panel;
    collapse(): Promise<void>;
    refresh(): void;
    getDefaultPanelSize(): number | undefined;
    onTabsOverflowChanged(sender: FakeTabBar, event: { titles: unknown[]; startIndex: number }): void;
}

describe('QaapSidePanelHandler', () => {
    useSuiteJSDOM();
    useSuiteAnimationFrameStub();

    function fakeTabBar(patch: Partial<FakeTabBar> = {}): FakeTabBar {
        const tabBar: FakeTabBar = {
            currentIndex: -1,
            currentTitle: null,
            titles: [],
            revealed: [],
            setHidden: hidden => { tabBar.hidden = hidden; },
            revealTab: index => { tabBar.revealed.push(index); },
            ...patch,
        };
        return tabBar;
    }

    function createHandler(side: 'left' | 'right' = 'left'): TestableHandler {
        const handler = Object.create(QaapSidePanelHandler.prototype) as TestableHandler;
        const dockPanel: TestableHandler['dockPanel'] = {
            setHidden: hidden => { dockPanel.hidden = hidden; },
            selectWidget: selected => { dockPanel.selected = selected; },
        };
        Object.assign(handler, {
            side,
            // Class field initialisers do not run under Object.create: mirror the real defaults.
            activityRailVisible: true,
            onDidChangeActivityRailVisibleEmitter: new Emitter<boolean>(),
            container: new Widget(),
            tabBar: fakeTabBar(),
            dockPanel,
            additionalViewsMenu: undefined,
            state: { expansion: SidePanel.ExpansionState.expanded, empty: false, pendingUpdate: Promise.resolve() },
            options: { emptySize: 140, initialSizeRatio: 0.2 },
            panelSizes: [],
            relayouts: 0,
            refreshes: 0,
            updateSashState: () => undefined,
            getPanelSize: () => 260,
            setPanelSize: (size: number) => {
                handler.panelSizes.push(size);
                return Promise.resolve();
            },
            scheduleContentRelayout: () => { handler.relayouts++; },
        });
        return handler;
    }

    function attachToShell(handler: TestableHandler, mobileOneColumn: boolean): void {
        const shell = document.createElement('div');
        shell.id = 'theia-app-shell';
        if (mobileOneColumn) {
            shell.classList.add(MOBILE_ONE_COLUMN_LAYOUT_CLASS);
        }
        shell.appendChild(handler.container.node);
        document.body.appendChild(shell);
    }

    afterEach(() => {
        document.body.replaceChildren();
    });

    describe('collapse', () => {
        function withCountedRefresh(handler: TestableHandler): TestableHandler {
            Object.assign(handler, { refresh: () => { handler.refreshes++; } });
            return handler;
        }

        it('clears the tab selection and relayouts on the mobile one-column shell', async () => {
            const handler = withCountedRefresh(createHandler());
            handler.tabBar.currentIndex = 2;
            attachToShell(handler, true);
            await handler.collapse();
            expect(handler.tabBar.currentIndex).to.equal(-1);
            expect(handler.refreshes).to.equal(1);
            expect(handler.relayouts).to.equal(1);
        });

        it('keeps the desktop collapse behaviour elsewhere', async () => {
            const handler = withCountedRefresh(createHandler());
            handler.tabBar.currentIndex = 2;
            attachToShell(handler, false);
            await handler.collapse();
            expect(handler.tabBar.currentIndex).to.equal(2);
            expect(handler.relayouts).to.equal(0);
        });
    });

    describe('refresh', () => {
        it('hides and collapses the left panel when no tab is selected, remembering its size', () => {
            const handler = createHandler('left');
            handler.tabBar.titles = [{}];
            handler.refresh();
            expect(handler.container.hasClass(COLLAPSED_CLASS)).to.equal(true);
            expect(handler.container.isHidden).to.equal(true);
            expect(handler.tabBar.hidden).to.equal(true);
            expect(handler.dockPanel.hidden).to.equal(true);
            expect(handler.state.expansion).to.equal(SidePanel.ExpansionState.collapsed);
            expect(handler.state.lastPanelSize).to.equal(260);
            expect(handler.panelSizes).to.deep.equal([0]);
        });

        it('expands a selected tab to the remembered size and shows its widget', async () => {
            const handler = createHandler('left');
            const owner = new Widget();
            handler.tabBar = fakeTabBar({ currentIndex: 0, currentTitle: { owner }, titles: [{}] });
            handler.state.expansion = SidePanel.ExpansionState.collapsed;
            handler.state.lastPanelSize = 320;
            handler.refresh();
            expect(handler.container.hasClass(COLLAPSED_CLASS)).to.equal(false);
            expect(handler.container.isHidden).to.equal(false);
            expect(handler.dockPanel.hidden).to.equal(false);
            expect(handler.dockPanel.selected).to.equal(owner);
            expect(handler.panelSizes).to.deep.equal([320]);
            expect(handler.state.expansion).to.equal(SidePanel.ExpansionState.expanding);
            await Promise.resolve();
            expect(handler.state.expansion).to.equal(SidePanel.ExpansionState.expanded);
        });

        it('shows the right activity strip while the panel has tabs and hides it when the panel is empty', () => {
            const handler = createHandler('right');
            const activityBar = { hidden: undefined as boolean | undefined, setHidden: (h: boolean) => { activityBar.hidden = h; } };
            handler.activityBar = activityBar;
            const owner = new Widget();
            handler.tabBar = fakeTabBar({ currentIndex: 0, currentTitle: { owner }, titles: [{}] });
            handler.refresh();
            expect(handler.tabBar.hidden).to.equal(false);
            expect(activityBar.hidden).to.equal(false);
            expect(handler.state.empty).to.equal(false);

            handler.tabBar = fakeTabBar({ currentIndex: -1, titles: [] });
            handler.refresh();
            expect(handler.tabBar.hidden).to.equal(true);
            expect(activityBar.hidden).to.equal(true);
        });
    });

    describe('activity bar layout by side', () => {
        function buildContainerHandler(side: 'left' | 'right'): {
            handler: QaapSidePanelHandler;
            sideBar: SideTabBar;
            container: BoxPanel;
        } {
            const handler = Object.create(QaapSidePanelHandler.prototype) as QaapSidePanelHandler;
            const dockPanel = new Widget() as Widget & { widgets: () => Widget[] };
            dockPanel.widgets = () => [];
            Object.assign(handler, {
                side,
                tabBarRendererFactory: () => Object.assign(new TabBar.Renderer(), {
                    tabBar: undefined,
                    contextMenuPath: undefined,
                    dispose: () => undefined,
                }),
                topMenu: new Widget(),
                additionalViewsMenu: new Widget(),
                bottomMenu: new Widget(),
                toolBar: new Widget(),
                dockPanel,
            });
            const sideBar = (handler as unknown as TestableHandler).createSideBar();
            Object.assign(handler, { tabBar: sideBar });
            const container = (handler as unknown as TestableHandler).createContainer() as BoxPanel;
            return { handler, sideBar, container };
        }

        it('keeps the left panel horizontal activity bar row at the top with a close button', () => {
            const { sideBar, container } = buildContainerHandler('left');
            expect(sideBar.orientation).to.equal('horizontal');
            expect(sideBar.hasClass('theia-app-left')).to.equal(true);
            expect(container.id).to.equal('theia-left-content-panel');

            const outerLayout = container.layout as BoxLayout;
            expect(outerLayout.direction).to.equal('top-to-bottom');
            expect(outerLayout.widgets).to.have.lengthOf(2);
            const activityBar = outerLayout.widgets[0] as BoxPanel;
            expect(activityBar.hasClass('theia-app-activity-bar-row')).to.equal(true);
            expect(activityBar.hasClass('theia-app-activity-bar-left')).to.equal(true);
            expect(activityBar.hasClass('theia-app-activity-bar-col')).to.equal(false);
            expect(Boolean(activityBar.node.querySelector('.theia-activity-bar-close-btn'))).to.equal(true);
            sideBar.dispose();
            container.dispose();
        });

        it('places a vertical activity bar column on the right edge of the right panel without a close button', () => {
            const { sideBar, container } = buildContainerHandler('right');
            expect(sideBar.orientation).to.equal('vertical');
            expect(sideBar.hasClass('theia-app-right')).to.equal(true);
            expect(container.id).to.equal('theia-right-content-panel');

            const outerLayout = container.layout as BoxLayout;
            expect(outerLayout.direction).to.equal('left-to-right');
            expect(outerLayout.widgets).to.have.lengthOf(2);
            const contentPanel = outerLayout.widgets[0] as BoxPanel;
            const activityBar = outerLayout.widgets[1] as BoxPanel;
            expect(contentPanel.hasClass('theia-app-activity-bar-col')).to.equal(false);
            expect(activityBar.hasClass('theia-app-activity-bar-col')).to.equal(true);
            expect(activityBar.hasClass('theia-app-activity-bar-right')).to.equal(true);
            expect(activityBar.hasClass('theia-app-activity-bar-row')).to.equal(false);
            expect((activityBar.layout as BoxLayout).direction).to.equal('top-to-bottom');
            expect(Boolean(activityBar.node.querySelector('.theia-activity-bar-close-btn'))).to.equal(false);
            sideBar.dispose();
            container.dispose();
        });
    });

    describe('default panel size', () => {
        it('is undefined before the panel is attached to a parent', () => {
            expect(createHandler().getDefaultPanelSize()).to.equal(undefined);
        });

        it('uses the parent width ratio and never goes below the empty size', () => {
            const handler = createHandler();
            const measure = (width: number): number | undefined => {
                Object.defineProperty(handler.container, 'parent', {
                    configurable: true,
                    value: { node: { clientWidth: width } },
                });
                return handler.getDefaultPanelSize();
            };
            expect(measure(1000)).to.equal(200);
            expect(measure(400)).to.equal(140);
        });

        it('gives the right panel the chat width instead of the core ratio', () => {
            const handler = createHandler('right');
            Object.defineProperty(handler.container, 'parent', {
                configurable: true,
                value: { node: { clientWidth: 1600 } },
            });
            expect(handler.getDefaultPanelSize()).to.equal(544);
        });
    });

    describe('tab overflow', () => {
        it('reveals the current tab when it scrolled into the overflow', () => {
            const handler = createHandler();
            const calls: unknown[] = [];
            handler.additionalViewsMenu = { calls, updateAdditionalViews: (...args: unknown[]) => { calls.push(args); } };
            const sender = fakeTabBar({ currentIndex: 3 });
            handler.onTabsOverflowChanged(sender, { titles: [], startIndex: 2 });
            expect(sender.revealed).to.deep.equal([3]);
            expect(calls).to.have.length(0);
        });

        it('lists overflowing tabs in the additional views menu otherwise', () => {
            const handler = createHandler();
            const calls: unknown[] = [];
            handler.additionalViewsMenu = { calls, updateAdditionalViews: (...args: unknown[]) => { calls.push(args); } };
            const sender = fakeTabBar({ currentIndex: 0 });
            handler.onTabsOverflowChanged(sender, { titles: [], startIndex: 2 });
            expect(sender.revealed).to.deep.equal([]);
            expect(calls).to.have.length(1);
        });
    });

    describe('right activity rail', () => {
        type RailHandler = TestableHandler & {
            activityRailVisible: boolean;
            onDidChangeActivityRailVisibleEmitter: Emitter<boolean>;
            rightContentPanel: { hidden?: boolean; setHidden(hidden: boolean): void } | undefined;
            setActivityRailVisible(visible: boolean): void;
            isActivityRailVisible(): boolean;
            getLayoutData(): { size?: number; activityRailVisible?: boolean };
            setLayoutData(data: { type: 'sidepanel'; size?: number; activityRailVisible?: boolean }): void;
            relayoutContent(): void;
            relayoutWidget(widget: unknown): void;
        };

        /** Right side handler with the rail and a fake content column; `open` selects the current tab. */
        function createRightRailHandler(options: { open: boolean; rail: boolean; tabs?: number; mobile?: boolean }): RailHandler {
            const handler = createHandler('right') as RailHandler;
            const owner = new Widget();
            const titles = Array.from({ length: options.tabs ?? 1 }, () => ({ owner, className: '' }));
            handler.tabBar = fakeTabBar({ titles, currentTitle: options.open ? { owner } : null, currentIndex: options.open ? 0 : -1 });
            handler.state.expansion = options.open ? SidePanel.ExpansionState.expanded : SidePanel.ExpansionState.collapsed;
            handler.activityRailVisible = options.rail;
            handler.onDidChangeActivityRailVisibleEmitter = new Emitter<boolean>();
            handler.activityBar = { hidden: undefined, setHidden(hidden: boolean): void { this.hidden = hidden; } };
            handler.rightContentPanel = { hidden: undefined, setHidden(hidden: boolean): void { this.hidden = hidden; } };
            if (options.mobile) {
                attachToShell(handler, true);
            }
            return handler;
        }

        it('rail and content: container, rail and content visible at the content width', () => {
            const handler = createRightRailHandler({ open: true, rail: true });
            handler.refresh();
            expect(handler.container.isHidden).to.equal(false);
            expect(handler.activityBar?.hidden).to.equal(false);
            expect(handler.rightContentPanel?.hidden).to.equal(false);
        });

        it('rail only: the rail stays visible at the strip width and the content column is hidden', () => {
            const handler = createRightRailHandler({ open: false, rail: true });
            handler.refresh();
            expect(handler.container.isHidden).to.equal(false);
            expect(handler.activityBar?.hidden).to.equal(false);
            expect(handler.rightContentPanel?.hidden).to.equal(true);
            expect(handler.tabBar.hidden).to.equal(false);
            expect(handler.panelSizes.at(-1)).to.equal(32);
        });

        it('content only: the content shows and the rail is hidden with it', () => {
            const handler = createRightRailHandler({ open: true, rail: false });
            handler.refresh();
            expect(handler.container.isHidden).to.equal(false);
            expect(handler.activityBar?.hidden).to.equal(true);
            expect(handler.rightContentPanel?.hidden).to.equal(false);
        });

        it('neither: everything is hidden and the panel collapses to zero', () => {
            const handler = createRightRailHandler({ open: false, rail: false });
            handler.refresh();
            expect(handler.container.isHidden).to.equal(true);
            expect(handler.activityBar?.hidden).to.equal(true);
            expect(handler.panelSizes.at(-1)).to.equal(0);
        });

        it('an empty right panel hides the rail even when the rail is set to visible', () => {
            const handler = createRightRailHandler({ open: false, rail: true, tabs: 0 });
            handler.refresh();
            expect(handler.container.isHidden).to.equal(true);
            expect(handler.activityBar?.hidden).to.equal(true);
            expect(handler.panelSizes.at(-1)).to.equal(0);
        });

        it('hiding the rail with content open keeps the open view and its title, and the content width', () => {
            const handler = createRightRailHandler({ open: true, rail: true });
            const title = handler.tabBar.currentTitle;
            handler.refresh();
            handler.setActivityRailVisible(false);
            expect(handler.tabBar.currentTitle).to.equal(title);
            expect(handler.isActivityRailVisible()).to.equal(false);
            expect(handler.activityBar?.hidden).to.equal(true);
            expect(handler.rightContentPanel?.hidden).to.equal(false);
            // The fake container is 260 wide; the rail takes 32 of it, so the container shrinks by 32.
            expect(handler.panelSizes.at(-1)).to.equal(228);
            expect(handler.state.lastPanelSize).to.equal(undefined);
        });

        it('showing the rail again with content open grows the container by the rail width', () => {
            const handler = createRightRailHandler({ open: true, rail: false });
            handler.setActivityRailVisible(true);
            expect(handler.isActivityRailVisible()).to.equal(true);
            expect(handler.activityBar?.hidden).to.equal(false);
            expect(handler.panelSizes.at(-1)).to.equal(292);
        });

        it('collapsing the content with the rail visible saves the content width, never the strip', () => {
            const handler = createRightRailHandler({ open: true, rail: true });
            handler.refresh();
            handler.tabBar.currentTitle = null;
            handler.refresh();
            expect(handler.state.lastPanelSize).to.equal(228);
            expect(handler.panelSizes.at(-1)).to.equal(32);
            expect(handler.container.isHidden).to.equal(false);
            expect(handler.rightContentPanel?.hidden).to.equal(true);
        });

        it('re-expanding from rail only restores the former content width on top of the rail', () => {
            const handler = createRightRailHandler({ open: true, rail: true });
            handler.refresh();
            handler.tabBar.currentTitle = null;
            handler.refresh();
            expect(handler.state.lastPanelSize).to.equal(228);
            // Expand again: the fake default would not be used because lastPanelSize is known.
            handler.tabBar.currentTitle = { owner: new Widget() };
            handler.state.expansion = SidePanel.ExpansionState.collapsed;
            handler.refresh();
            expect(handler.panelSizes.at(-1)).to.equal(260);
            expect(handler.state.lastPanelSize).to.equal(228);
        });

        it('hiding the rail while collapsed hides the strip and keeps the remembered content width', () => {
            const handler = createRightRailHandler({ open: false, rail: true });
            handler.state.lastPanelSize = 300;
            handler.setActivityRailVisible(false);
            expect(handler.container.isHidden).to.equal(true);
            expect(handler.panelSizes.at(-1)).to.equal(0);
            expect(handler.state.lastPanelSize).to.equal(300);
        });

        it('relayout runs for the rail when the content is hidden but the rail is shown', () => {
            const handler = createRightRailHandler({ open: false, rail: true });
            handler.refresh();
            const relayed: unknown[] = [];
            handler.relayoutWidget = (widget: unknown): void => { relayed.push(widget); };
            (handler.dockPanel as unknown as { isHidden?: boolean }).isHidden = true;
            handler.relayoutContent();
            expect(relayed).to.include(handler.activityBar);
        });

        it('relayout stays skipped with the rail hidden and the content collapsed', () => {
            const handler = createRightRailHandler({ open: false, rail: false });
            handler.refresh();
            const relayed: unknown[] = [];
            handler.relayoutWidget = (widget: unknown): void => { relayed.push(widget); };
            (handler.dockPanel as unknown as { isHidden?: boolean }).isHidden = true;
            handler.relayoutContent();
            expect(relayed).to.deep.equal([]);
        });

        it('persists the rail flag and stores the content width in the layout data', () => {
            const handler = createRightRailHandler({ open: true, rail: false });
            handler.activityRailVisible = true;
            const data = handler.getLayoutData();
            expect(data.activityRailVisible).to.equal(true);
            // The fake panel is 260 wide with the rail on, so the stored content width is 228.
            expect(data.size).to.equal(228);
        });

        it('round trips the rail flag through the layout data', () => {
            const handler = createRightRailHandler({ open: false, rail: true });
            handler.setLayoutData({ type: 'sidepanel', size: 200, activityRailVisible: false });
            expect(handler.isActivityRailVisible()).to.equal(false);
            expect(handler.state.lastPanelSize).to.equal(200);
            expect(handler.getLayoutData().activityRailVisible).to.equal(false);
        });

        it('a missing rail flag in saved layouts means visible', () => {
            const handler = createRightRailHandler({ open: false, rail: false });
            handler.setLayoutData({ type: 'sidepanel', size: 200 });
            expect(handler.isActivityRailVisible()).to.equal(true);
        });

        it('mobile one-column keeps the legacy collapse: the rail flag has no effect', () => {
            const handler = createRightRailHandler({ open: false, rail: true, mobile: true });
            handler.refresh();
            expect(handler.container.isHidden).to.equal(true);
            expect(handler.activityBar?.hidden).to.equal(true);
            expect(handler.panelSizes.at(-1)).to.equal(0);
        });

        it('crossing into mobile one-column hides the rail-only strip again', () => {
            const handler = createRightRailHandler({ open: false, rail: true });
            handler.refresh();
            expect(handler.panelSizes.at(-1)).to.equal(32);
            const shell = document.createElement('div');
            shell.id = 'theia-app-shell';
            shell.classList.add(MOBILE_ONE_COLUMN_LAYOUT_CLASS);
            shell.appendChild(handler.container.node);
            document.body.appendChild(shell);
            handler.refresh();
            expect(handler.container.isHidden).to.equal(true);
            expect(handler.panelSizes.at(-1)).to.equal(0);
        });

        it('the left side ignores the rail and keeps its layout data unchanged', () => {
            const handler = createHandler('left') as RailHandler;
            handler.tabBar = fakeTabBar({ titles: [], currentTitle: null });
            handler.state.expansion = SidePanel.ExpansionState.collapsed;
            handler.setLayoutData({ type: 'sidepanel', size: 200 });
            expect(handler.getLayoutData()).to.not.have.property('activityRailVisible');
            expect(handler.state.lastPanelSize).to.equal(200);
        });
    });
});
