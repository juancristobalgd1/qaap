// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { PassThrough } from 'stream';
import { QaapAgentTerminalService, type QaapTrackableTerminalProcess } from './qaap-agent-terminal-service';
import {
    QaapTerminalFlowControl,
    QAAP_TERMINAL_FLOW_FREE_CHARS as FREE,
    QAAP_TERMINAL_FLOW_WINDOW_MS as WINDOW,
    type QaapPausablePty,
    type QaapTerminalFlow,
} from './qaap-terminal-flow-control';

describe('QaapTerminalFlowControl', () => {
    let now: number;
    let timers: Array<{ at: number; run: () => void }>;
    let control: QaapTerminalFlowControl;

    const terminal = (): { flow: QaapTerminalFlow; pty: QaapPausablePty; calls: string[] } => {
        const calls: string[] = [];
        return {
            flow: { windowId: 0, chars: 0, paused: false },
            pty: { pause: () => calls.push('pause'), resume: () => calls.push('resume') },
            calls,
        };
    };

    beforeEach(() => {
        now = 1000;
        timers = [];
        control = new QaapTerminalFlowControl(FREE * 4, () => now, (run, delay) => timers.push({ at: now + delay, run }));
    });

    it('pauses a terminal that spends the budget until the window ends', () => {
        const chatty = terminal();
        for (let i = 0; i < 4; i++) {
            control.record(chatty.flow, chatty.pty, FREE);
        }
        expect(chatty.calls).to.deep.equal([]);
        now += 30;
        control.record(chatty.flow, chatty.pty, 1);
        control.record(chatty.flow, chatty.pty, 1);
        expect(chatty.calls).to.deep.equal(['pause']);
        expect(timers.map(timer => timer.at)).to.deep.equal([1000 + WINDOW]);
        now += WINDOW - 30;
        timers[0].run();
        control.record(chatty.flow, chatty.pty, FREE);
        expect(chatty.calls).to.deep.equal(['pause', 'resume']);
    });

    it('shares the budget between terminals but never pauses a quiet one', () => {
        const [chatty, typing] = [terminal(), terminal()];
        control.record(chatty.flow, chatty.pty, FREE * 8);
        control.record(typing.flow, typing.pty, 20);
        expect(chatty.calls).to.deep.equal(['pause']);
        expect(typing.calls).to.deep.equal([]);
    });

    it('tolerates a terminal closed while paused', () => {
        const flow: QaapTerminalFlow = { windowId: 0, chars: 0, paused: false };
        control.record(flow, { pause: () => undefined, resume: () => { throw new Error('closed'); } }, FREE * 8);
        timers[0].run();
        expect(flow.paused).to.equal(false);
    });

    it('is applied by the terminal service to the PTY behind a process', () => {
        const calls: string[] = [];
        const output = new PassThrough();
        const process: QaapTrackableTerminalProcess & { terminal: QaapPausablePty } = {
            id: 1,
            terminal: { pause: () => calls.push('pause'), resume: () => undefined },
            write: () => undefined,
            kill: () => undefined,
            createOutputStream: () => output,
            onExit: () => ({ dispose: () => undefined }),
            onError: () => ({ dispose: () => undefined }),
        };
        new QaapAgentTerminalService().trackProcess(process, 'alice');
        output.write('ready\n');
        expect(calls).to.deep.equal([]);
        output.write('x'.repeat(1000 * 1000));
        expect(calls).to.deep.equal(['pause']);
    });
});
