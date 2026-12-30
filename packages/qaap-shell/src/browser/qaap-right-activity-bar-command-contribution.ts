// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Command, CommandContribution, CommandRegistry } from '@theia/core/lib/common/command';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { QaapSidePanelHandler } from './qaap-side-panel-handler';

export const QAAP_TOGGLE_RIGHT_ACTIVITY_BAR_COMMAND_ID = 'qaap.toggleRightActivityBar';

export const QAAP_TOGGLE_RIGHT_ACTIVITY_BAR_COMMAND: Command = Command.toLocalizedCommand({
    id: QAAP_TOGGLE_RIGHT_ACTIVITY_BAR_COMMAND_ID,
    label: 'Toggle Right Activity Bar'
}, 'qaap/shell/toggleRightActivityBar');

/** Shows or hides only the right icon rail; the open right view is left as it is. */
@injectable()
export class QaapRightActivityBarCommandContribution implements CommandContribution {

    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    protected get handler(): QaapSidePanelHandler | undefined {
        const handler = this.shell.rightPanelHandler;
        return handler instanceof QaapSidePanelHandler ? handler : undefined;
    }

    registerCommands(registry: CommandRegistry): void {
        registry.registerCommand(QAAP_TOGGLE_RIGHT_ACTIVITY_BAR_COMMAND, {
            isEnabled: () => this.shell.getWidgets('right').length > 0,
            isToggled: () => this.handler?.isActivityRailVisible() ?? false,
            execute: () => {
                const handler = this.handler;
                if (handler) {
                    handler.setActivityRailVisible(!handler.isActivityRailVisible());
                }
            }
        });
    }
}
