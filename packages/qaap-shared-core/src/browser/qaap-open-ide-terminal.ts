// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import type { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import type { TerminalWidget } from '@theia/terminal/lib/browser/base/terminal-widget';

/**
 * Shows the user's terminal in the IDE, or a new one when there is none. `newTerminal` only creates the widget:
 * without `start()` it has no shell behind it and stays blank.
 */
export async function openIdeTerminal(terminalService: TerminalService): Promise<TerminalWidget> {
    const existing = [terminalService.currentTerminal, terminalService.lastUsedTerminal, ...terminalService.all]
        .find(candidate => candidate && !candidate.isDisposed && !candidate.hiddenFromUser);
    const terminal = existing ?? await terminalService.newTerminal({});
    if (!existing) {
        await terminal.start();
    }
    await terminalService.open(terminal, { mode: 'activate' });
    return terminal;
}

/** Whether the user sees a terminal in the bottom panel; another view there, such as Problems, does not count. */
export function isIdeTerminalVisible(shell: Pick<ApplicationShell, 'isExpanded' | 'getWidgets'>): boolean {
    return shell.isExpanded('bottom') && shell.getWidgets('bottom').some(widget => widget.id.startsWith('terminal-') && widget.isVisible);
}
