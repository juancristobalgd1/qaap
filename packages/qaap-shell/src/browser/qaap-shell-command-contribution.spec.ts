// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
FrontendApplicationConfigProvider.set({});

import { expect } from 'chai';
import { Widget } from '@theia/core/lib/browser';
import { BOTTOM_AREA_ID, MAIN_AREA_ID } from '@theia/core/lib/browser/shell/theia-dock-panel';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { BOTTOM_PANEL_CLOSE_TOOLBAR_PRIORITY, QaapTabBarToolbarRegistry } from './qaap-tab-bar-toolbar-registry';
import { QAAP_CLOSE_BOTTOM_PANEL_COMMAND_ID, QaapShellCommandContribution } from './qaap-shell-command-contribution';

disableJSDOM();

describe('QaapShellCommandContribution', () => {
    let cleanupDom: (() => void) | undefined;

    before(() => {
        cleanupDom = enableJSDOM();
    });

    after(() => {
        cleanupDom?.();
        cleanupDom = undefined;
    });

    it('registers the bottom-panel close command and toolbar item for bottom-area widgets', async () => {
        const collapsed: string[] = [];
        const contribution = new QaapShellCommandContribution();
        (contribution as unknown as { shell: { collapsePanel(area: string): void; isExpanded(): boolean } }).shell = {
            collapsePanel: (area: string) => collapsed.push(area),
            isExpanded: () => true,
        };

        const commands = new CommandRegistry({ getContributions: () => [] });
        contribution.registerCommands(commands);

        const bottomParent = new Widget();
        bottomParent.id = BOTTOM_AREA_ID;
        const bottomWidget = new Widget();
        Object.defineProperty(bottomWidget, 'parent', { value: bottomParent });

        const mainParent = new Widget();
        mainParent.id = MAIN_AREA_ID;
        const mainWidget = new Widget();
        Object.defineProperty(mainWidget, 'parent', { value: mainParent });

        expect(commands.isVisible(QAAP_CLOSE_BOTTOM_PANEL_COMMAND_ID, bottomWidget)).to.equal(true);
        expect(commands.isVisible(QAAP_CLOSE_BOTTOM_PANEL_COMMAND_ID, mainWidget)).to.equal(false);

        await commands.executeCommand(QAAP_CLOSE_BOTTOM_PANEL_COMMAND_ID, bottomWidget);
        expect(collapsed).to.deep.equal(['bottom']);

        const registered: Array<{ id: string; priority?: number }> = [];
        const toolbar = new QaapTabBarToolbarRegistry();
        const originalSuperRegister = TabBarToolbarRegistry.prototype.registerItem;
        TabBarToolbarRegistry.prototype.registerItem = function (item: { id: string; priority?: number }): { dispose(): void } {
            registered.push(item);
            return { dispose: () => undefined };
        };
        try {
            contribution.registerToolbarItems(toolbar);
        } finally {
            TabBarToolbarRegistry.prototype.registerItem = originalSuperRegister;
        }

        expect(registered).to.have.lengthOf(1);
        expect(registered[0].id).to.equal(QAAP_CLOSE_BOTTOM_PANEL_COMMAND_ID);
        expect(registered[0].priority).to.equal(BOTTOM_PANEL_CLOSE_TOOLBAR_PRIORITY);
    });
});
