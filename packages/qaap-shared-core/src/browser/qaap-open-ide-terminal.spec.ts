// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import type { TerminalService } from '@theia/terminal/lib/browser/base/terminal-service';
import { isIdeTerminalVisible, openIdeTerminal } from './qaap-open-ide-terminal';

describe('openIdeTerminal', () => {

    function service(state: object = {}): { service: TerminalService, calls: string[] } {
        const calls: string[] = [];
        return {
            calls,
            service: {
                all: [],
                newTerminal: async () => ({ id: 'new', start: async () => { calls.push('start new'); return 1; } }),
                open: async (terminal: { id: string }) => { calls.push(`open ${terminal.id}`); },
                ...state
            } as unknown as TerminalService
        };
    }

    it('starts the shell of a new terminal before showing it', async () => {
        const { service: terminals, calls } = service();
        await openIdeTerminal(terminals);
        expect(calls).to.deep.equal(['start new', 'open new']);
    });

    it('shows a terminal that is already there without starting another shell', async () => {
        const { service: terminals, calls } = service({ all: [{ id: 'hidden', hiddenFromUser: true }, { id: 'mine' }] });
        await openIdeTerminal(terminals);
        expect(calls).to.deep.equal(['open mine']);
    });

    it('skips a terminal that was closed or belongs to Qaap', async () => {
        const { service: terminals, calls } = service({
            currentTerminal: { id: 'preview', hiddenFromUser: true },
            lastUsedTerminal: { id: 'closed', isDisposed: true }
        });
        await openIdeTerminal(terminals);
        expect(calls).to.deep.equal(['start new', 'open new']);
    });
});

describe('isIdeTerminalVisible', () => {

    const visible = (expanded: boolean, ...widgets: { id: string, isVisible: boolean }[]): boolean => isIdeTerminalVisible({
        isExpanded: () => expanded,
        getWidgets: () => widgets
    } as unknown as ApplicationShell);

    it('is true only while a terminal is on screen', () => {
        expect(visible(true, { id: 'problems', isVisible: false }, { id: 'terminal-0', isVisible: true })).to.equal(true);
        expect(visible(false, { id: 'terminal-0', isVisible: true })).to.equal(false);
    });

    it('is false while the bottom panel shows something else', () => {
        expect(visible(true, { id: 'problems', isVisible: true })).to.equal(false);
        expect(visible(true, { id: 'problems', isVisible: true }, { id: 'terminal-0', isVisible: false })).to.equal(false);
    });
});
