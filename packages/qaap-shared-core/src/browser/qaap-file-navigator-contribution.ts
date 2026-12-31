// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { find } from '@lumino/algorithm';
import { FrontendApplication, ViewContainer } from '@theia/core/lib/browser';
import { OpenViewArguments } from '@theia/core/lib/browser/shell/view-contribution';
import { SidePanelItemVisibility } from '@theia/core/lib/browser/shell/side-panel-item-visibility';
import {
    MOBILE_ONE_COLUMN_LAYOUT_CLASS,
    matchesMobileOneColumnLayout,
} from '@theia/core/lib/browser/shell/mobile-layout-state';
import { FileNavigatorContribution } from '@theia/navigator/lib/browser/navigator-contribution';
import { EXPLORER_VIEW_CONTAINER_ID } from '@theia/navigator/lib/browser/navigator-widget-factory';
import { FILE_NAVIGATOR_ID, FileNavigatorWidget } from '@theia/navigator/lib/browser/navigator-widget';
import { shouldDeferWorkHubIdeLayoutInit } from './qaap-defer-terminal-layout-init';

/**
 * Ensures the Explorer (file tree) is registered in the left activity strip. On desktop it is
 * opened on startup unless the user explicitly hid it; on narrow mobile one-column layout the left
 * sheet stays collapsed until the user opens it (swipe / activity tab).
 */
@injectable()
export class QaapFileNavigatorContribution extends FileNavigatorContribution {

    @inject(SidePanelItemVisibility) @optional()
    protected readonly sidePanelItemVisibility?: SidePanelItemVisibility;

    override async initializeLayout(_app: FrontendApplication): Promise<void> {
        if (shouldDeferWorkHubIdeLayoutInit()) {
            return;
        }
        await this.ensureExplorerInLeftPanel(await this.shouldActivateExplorerOnStartupAsync());
    }

    onDidInitializeLayout(_app: FrontendApplication): void {
        if (shouldDeferWorkHubIdeLayoutInit()) {
            return;
        }
        void (async () => {
            if (!matchesMobileOneColumnLayout()) {
                await Promise.race([
                    this.shell.pendingUpdates,
                    new Promise<void>(resolve => window.setTimeout(resolve, 4000)),
                ]);
            }
            const activate = await this.shouldActivateExplorerOnStartupAsync();
            await this.ensureExplorerInLeftPanel(activate);
        })();
    }

    /** Register the explorer tab without expanding the mobile side sheet on startup / reload. */
    protected shouldActivateExplorerOnStartup(): boolean {
        return !matchesMobileOneColumnLayout()
            && !this.shell.node.classList.contains(MOBILE_ONE_COLUMN_LAYOUT_CLASS);
    }

    /**
     * Respect persisted side-panel visibility choices on startup and reload so a hidden Explorer
     * does not steal focus back from the restored left-panel tab.
     */
    protected async shouldActivateExplorerOnStartupAsync(): Promise<boolean> {
        if (!this.shouldActivateExplorerOnStartup()) {
            return false;
        }
        if (this.sidePanelItemVisibility) {
            await this.sidePanelItemVisibility.ready;
            if (this.sidePanelItemVisibility.isHidden(EXPLORER_VIEW_CONTAINER_ID)) {
                return false;
            }
        }
        return true;
    }

    override async openView(args: Partial<OpenViewArguments> = {}): Promise<FileNavigatorWidget> {
        if (matchesMobileOneColumnLayout()) {
            // Mobile mode never opens the IDE Explorer; return the widget without revealing it.
            return this.widgetManager.getOrCreateWidget<FileNavigatorWidget>(FILE_NAVIGATOR_ID);
        }
        const activate = args.activate !== false;
        const reveal = args.reveal !== false;
        const navigator = await this.widgetManager.getOrCreateWidget<FileNavigatorWidget>(FILE_NAVIGATOR_ID);
        if (args.toggle) {
            const viewContainer = await this.widgetManager.getOrCreateWidget<ViewContainer>(EXPLORER_VIEW_CONTAINER_ID);
            const area = this.shell.getAreaFor(viewContainer);
            const tabBar = area ? this.shell.getTabBarFor(viewContainer) : undefined;
            if (area && tabBar?.currentTitle === viewContainer.title && this.shell.isExpanded(area)) {
                await this.shell.collapsePanel(area);
                return navigator;
            }
        }
        await this.ensureExplorerInLeftPanel(activate || reveal);
        return navigator;
    }

    /**
     * Register the explorer view container on the left activity strip and optionally show the file tree.
     */
    protected async ensureExplorerInLeftPanel(activate: boolean): Promise<void> {
        const viewContainer = await this.widgetManager.getOrCreateWidget<ViewContainer>(EXPLORER_VIEW_CONTAINER_ID);
        const leftHandler = this.shell.leftPanelHandler;
        const tabBar = leftHandler.tabBar;
        const hasTab = tabBar.titles.some(title => title.owner.id === EXPLORER_VIEW_CONTAINER_ID);
        const inDock = find(leftHandler.dockPanel.widgets(), w => w.id === EXPLORER_VIEW_CONTAINER_ID);

        if (!hasTab) {
            if (!inDock) {
                await this.shell.addWidget(viewContainer, {
                    area: 'left',
                    rank: this.defaultViewOptions.rank,
                });
            } else {
                tabBar.insertTab(0, viewContainer.title);
                leftHandler.refresh();
            }
        }

        if (activate) {
            await this.shell.activateWidget(EXPLORER_VIEW_CONTAINER_ID);
            await this.shell.revealWidget(FILE_NAVIGATOR_ID);
        }
    }

}
