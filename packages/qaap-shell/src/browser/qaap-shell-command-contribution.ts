// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Command, CommandContribution, CommandHandler, CommandRegistry } from '@theia/core/lib/common/command';
import { codicon, Widget } from '@theia/core/lib/browser';
import { CommonCommands } from '@theia/core/lib/browser/common-commands';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { BOTTOM_AREA_ID } from '@theia/core/lib/browser/shell/theia-dock-panel';
import { TabBarToolbarContribution, TabBarToolbarRegistry } from '@theia/core/lib/browser/shell/tab-bar-toolbar';

export const QAAP_CLOSE_BOTTOM_PANEL_COMMAND_ID = 'terminal:manager-close-bottom-panel';

export const QAAP_CLOSE_BOTTOM_PANEL_COMMAND: Command = Command.toLocalizedCommand({
    id: QAAP_CLOSE_BOTTOM_PANEL_COMMAND_ID,
    label: 'Close Panel',
    iconClass: codicon('close'),
}, 'qaap/shell/closeBottomPanel');

/**
 * Adds `isToggled` for the bottom panel toggle (upstream command omits it) and provides the
 * close button in the bottom-panel tab-bar toolbar for every bottom-area view.
 */
@injectable()
export class QaapShellCommandContribution implements CommandContribution, TabBarToolbarContribution {

    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    registerCommands(registry: CommandRegistry): void {
        registry.registerCommand(QAAP_CLOSE_BOTTOM_PANEL_COMMAND, {
            execute: () => this.shell.collapsePanel('bottom'),
            isVisible: widget => widget instanceof Widget && widget.parent?.id === BOTTOM_AREA_ID,
        });
    }

    registerHandlers(registry: CommandRegistry): void {
        const handler: CommandHandler = {
            isEnabled: () => false,
            isToggled: () => this.shell.isExpanded('bottom'),
            execute: () => undefined
        };
        registry.registerHandler(CommonCommands.TOGGLE_BOTTOM_PANEL.id, handler);
    }

    registerToolbarItems(toolbar: TabBarToolbarRegistry): void {
        toolbar.registerItem({
            id: QAAP_CLOSE_BOTTOM_PANEL_COMMAND.id,
            command: QAAP_CLOSE_BOTTOM_PANEL_COMMAND.id,
            icon: codicon('close'),
        });
    }
}
