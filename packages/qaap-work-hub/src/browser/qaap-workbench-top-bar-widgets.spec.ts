// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import {
    clearPreferDesktopIde,
    markPreferDesktopIde,
} from '@theia/qaap-shared-core/lib/common/qaap-mobile-work-surface-preference';

disableImportJSDOM();

describe('qaap-workbench-top-bar-widgets', () => {

    let disableJSDOM: (() => void) | undefined;
    let originalMatchMedia: typeof window.matchMedia;
    let mobileOneColumnLayoutMediaQuery: string;
    let shouldShowMobileIdeHeaderViews: typeof import('./qaap-workbench-top-bar-widgets').shouldShowMobileIdeHeaderViews;

    before(() => {
        disableJSDOM = enableJSDOM();
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        mobileOneColumnLayoutMediaQuery = require('@theia/core/lib/browser/shell/mobile-layout-state').MOBILE_ONE_COLUMN_LAYOUT_MEDIA_QUERY;
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        shouldShowMobileIdeHeaderViews = require('./qaap-workbench-top-bar-widgets').shouldShowMobileIdeHeaderViews;
        originalMatchMedia = window.matchMedia;
    });

    beforeEach(() => {
        window.matchMedia = (query: string): MediaQueryList => ({
            matches: query === mobileOneColumnLayoutMediaQuery,
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        } as MediaQueryList);
        clearPreferDesktopIde();
    });

    after(() => {
        clearPreferDesktopIde();
        window.matchMedia = originalMatchMedia;
        disableJSDOM?.();
    });

    it('allows mobile header views on the Work Hub surface', () => {
        expect(shouldShowMobileIdeHeaderViews()).to.equal(true);
    });

    it('hides mobile header views when the classic IDE is active', () => {
        markPreferDesktopIde();
        expect(shouldShowMobileIdeHeaderViews()).to.equal(false);
    });

    it('keeps mobile header views hidden when the IDE body marker survives a narrow resize', () => {
        document.body.classList.add('theia-mobile-mod-desktop-ide');
        expect(shouldShowMobileIdeHeaderViews()).to.equal(false);
        document.body.classList.remove('theia-mobile-mod-desktop-ide');
    });

    it('does not mount a Back to Work Hub button in the IDE history nav', () => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { Event } = require('@theia/core/lib/common');
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { QaapWorkbenchHistoryNavWidget } = require('./qaap-workbench-top-bar-widgets');
        const commands = {
            onDidExecuteCommand: Event.None,
            onCommandsChanged: Event.None,
            isEnabled: () => false,
            executeCommand: async () => undefined,
        };
        const workspaceService = {
            onWorkspaceChanged: Event.None,
            onWorkspaceLocationChanged: Event.None,
        };
        const widget = new QaapWorkbenchHistoryNavWidget(commands, workspaceService);
        expect(widget.node.querySelector('.theia-workbench-projects-return-nav-btn')).to.equal(null);
        expect(widget.node.querySelector('.theia-workbench-dashboard-nav-btn')).to.equal(null);
        expect(widget.node.querySelectorAll('.theia-workbench-history-nav-btn')).to.have.length(2);
        widget.dispose();
    });

    describe('right controls AI chat button', () => {

        let originalRequestAnimationFrame: typeof window.requestAnimationFrame | undefined;
        let originalCancelAnimationFrame: typeof window.cancelAnimationFrame | undefined;

        before(() => {
            // jsdom has no animation frames; the widget schedules and cancels frame-based updates.
            originalRequestAnimationFrame = window.requestAnimationFrame;
            originalCancelAnimationFrame = window.cancelAnimationFrame;
            window.requestAnimationFrame = (callback: FrameRequestCallback): number => setTimeout(() => callback(Date.now()), 0) as unknown as number;
            window.cancelAnimationFrame = (handle: number): void => clearTimeout(handle);
        });

        after(() => {
            window.requestAnimationFrame = originalRequestAnimationFrame as typeof window.requestAnimationFrame;
            window.cancelAnimationFrame = originalCancelAnimationFrame as typeof window.cancelAnimationFrame;
        });

        interface FakeRightControlsState {
            /** Whether the right icon rail is shown (command `isToggled`). */
            railVisible: boolean;
            rightWidgets: number;
            /** Commands that are explicitly disabled in the fake registry. */
            disabled?: string[];
        }

        /** Builds the right controls with fake services; `executed` records the command ids run. */
        const createRightControls = (state: FakeRightControlsState): { widget: any; executed: string[] } => {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { Event } = require('@theia/core/lib/common');
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { QAAP_TOGGLE_RIGHT_ACTIVITY_BAR_COMMAND_ID } = require('@theia/qaap-shell/lib/browser/qaap-right-activity-bar-command-contribution');
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { QaapWorkbenchRightControlsWidget } = require('./qaap-workbench-top-bar-widgets');
            const executed: string[] = [];
            const commands = {
                onDidExecuteCommand: Event.None,
                onCommandsChanged: Event.None,
                getCommand: () => undefined,
                isEnabled: (id: string) => {
                    if (state.disabled?.includes(id)) {
                        return false;
                    }
                    return id === 'aiChat:toggle' || (id === QAAP_TOGGLE_RIGHT_ACTIVITY_BAR_COMMAND_ID && state.rightWidgets > 0);
                },
                isToggled: (id: string) => id === QAAP_TOGGLE_RIGHT_ACTIVITY_BAR_COMMAND_ID && state.railVisible,
                executeCommand: async (id: string) => {
                    executed.push(id);
                    return undefined;
                },
            };
            const shell = {
                node: document.createElement('div'),
                onDidChangeActiveWidget: Event.None,
                onDidChangeCurrentWidget: Event.None,
                onDidAddWidget: Event.None,
                onDidRemoveWidget: Event.None,
                // Not a QaapSidePanelHandler: the widget then subscribes to nothing on the handler.
                rightPanelHandler: { state: { expansion: 'collapsed' } },
                isExpanded: () => false,
                collapsePanel: () => undefined,
                expandPanel: () => undefined,
            };
            const workspaceService = {
                onWorkspaceChanged: Event.None,
                onWorkspaceLocationChanged: Event.None,
            };
            const widget = new QaapWorkbenchRightControlsWidget(commands, shell, undefined, {}, {}, workspaceService);
            return { widget, executed };
        };

        const clickAiChat = (widget: any): void => {
            widget['aiChatBtn'].click();
        };

        const railCommandId = (): string => require('@theia/qaap-shell/lib/browser/qaap-right-activity-bar-command-contribution').QAAP_TOGGLE_RIGHT_ACTIVITY_BAR_COMMAND_ID;

        it('desktop click runs qaap.toggleRightActivityBar and not core.toggle.right.panel or aiChat:toggle', () => {
            markPreferDesktopIde();
            const { widget, executed } = createRightControls({ railVisible: true, rightWidgets: 2 });
            clickAiChat(widget);
            expect(executed).to.deep.equal([railCommandId()]);
            expect(executed).to.not.include('core.toggle.right.panel');
            expect(executed).to.not.include('aiChat:toggle');
            widget.dispose();
        });

        it('desktop click falls back to aiChat:toggle when the right panel has no widgets', () => {
            markPreferDesktopIde();
            const { widget, executed } = createRightControls({ railVisible: false, rightWidgets: 0 });
            clickAiChat(widget);
            expect(executed).to.deep.equal(['aiChat:toggle']);
            widget.dispose();
        });

        it('desktop button is disabled only when neither command is enabled', () => {
            markPreferDesktopIde();
            const { widget } = createRightControls({ railVisible: false, rightWidgets: 0 });
            // aiChat:toggle is enabled in the fake, so the button stays enabled.
            widget.refreshChrome();
            expect(widget['aiChatBtn'].disabled).to.equal(false);
            widget.dispose();

            const disabledBoth = createRightControls({ railVisible: false, rightWidgets: 0, disabled: ['aiChat:toggle'] });
            disabledBoth.widget.refreshChrome();
            expect(disabledBoth.widget['aiChatBtn'].disabled).to.equal(true);
            disabledBoth.widget.dispose();
        });

        it('desktop label and aria-expanded follow the rail state from isToggled', () => {
            markPreferDesktopIde();
            const state: FakeRightControlsState = { railVisible: false, rightWidgets: 1 };
            const { widget } = createRightControls(state);
            widget.refreshChrome();
            expect(widget['aiChatBtn'].title).to.equal('Show Right Sidebar');
            expect(widget['aiChatBtn'].getAttribute('aria-label')).to.equal('Show Right Sidebar');
            expect(widget['aiChatBtn'].getAttribute('aria-expanded')).to.equal('false');
            expect(widget['aiChatBtn'].classList.contains('theia-mod-toggled')).to.equal(false);
            state.railVisible = true;
            widget.refreshChrome();
            expect(widget['aiChatBtn'].title).to.equal('Hide Right Sidebar');
            expect(widget['aiChatBtn'].getAttribute('aria-label')).to.equal('Hide Right Sidebar');
            expect(widget['aiChatBtn'].getAttribute('aria-expanded')).to.equal('true');
            expect(widget['aiChatBtn'].classList.contains('theia-mod-toggled')).to.equal(false);
            widget.dispose();
        });

        it('desktop label is right after a reload with the rail saved as hidden', () => {
            markPreferDesktopIde();
            // Attach runs updateEnabledStates; the restored rail flag is already false at that point.
            const { widget } = createRightControls({ railVisible: false, rightWidgets: 1 });
            widget.refreshChrome();
            expect(widget['aiChatBtn'].title).to.equal('Show Right Sidebar');
            widget.dispose();
        });

        it('mobile click does not run the right activity rail or core.toggle.right.panel', () => {
            // No markPreferDesktopIde(): the one-column Work Hub surface is narrow.
            const { widget, executed } = createRightControls({ railVisible: true, rightWidgets: 2 });
            clickAiChat(widget);
            expect(executed).to.not.include(railCommandId());
            expect(executed).to.not.include('core.toggle.right.panel');
            expect(executed).to.deep.equal(['aiChat:toggle']);
            expect(widget['aiChatBtn'].hasAttribute('aria-expanded')).to.equal(false);
            widget.dispose();
        });
    });
});
