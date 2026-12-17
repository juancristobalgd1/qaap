// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    agentProcessRunsCommand,
    parseProcessList,
    QAAP_OPENCODE_MID_TURN_STALL_MS,
    resolveOpencodeMidTurnStallMs,
    startOpencodeMidTurnStallWatch,
} from './qaap-opencode-mid-turn-stall-watch';

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('OpenCode mid-turn stall watch', () => {

    it('resolves the timeout from the env: default, override, off', () => {
        expect(resolveOpencodeMidTurnStallMs({})).to.equal(QAAP_OPENCODE_MID_TURN_STALL_MS);
        expect(resolveOpencodeMidTurnStallMs({ QAAP_OPENCODE_MID_TURN_STALL_MS: '90000' })).to.equal(90000);
        expect(resolveOpencodeMidTurnStallMs({ QAAP_OPENCODE_MID_TURN_STALL_MS: '0' })).to.equal(undefined);
        expect(resolveOpencodeMidTurnStallMs({ QAAP_OPENCODE_MID_TURN_STALL_MS: '5' })).to.equal(1000);
        expect(resolveOpencodeMidTurnStallMs({ QAAP_OPENCODE_MID_TURN_STALL_MS: 'soon' })).to.equal(QAAP_OPENCODE_MID_TURN_STALL_MS);
    });

    it('tells a command started while silent from the session\'s servers, and "cannot tell" without descendants', () => {
        const ps = parseProcessList([
            '  100     1   10:00 opencode',
            '  101   100   09:58 node',
            '  103   101    0:40 npm',
            '  200     1 1-02:00:00 opencode',
            '  201   200   09:59 node',
        ].join('\n'));
        expect(ps.find(entry => entry.pid === 200)?.elapsedSeconds).to.equal(86400 + 7200);
        // Silent for 60 s: `npm` started 40 s ago, after the last output.
        expect(agentProcessRunsCommand(100, ps, 60)).to.equal(true);
        // Silent for 60 s: only the session's MCP server, started ten minutes ago.
        expect(agentProcessRunsCommand(200, ps, 60)).to.equal(false);
        expect(agentProcessRunsCommand(300, ps, 60)).to.equal(undefined);
    });

    it('cuts after silence with no command running, only once the model has answered', async () => {
        let stalled = 0;
        const watch = startOpencodeMidTurnStallWatch({
            timeoutMs: 20,
            isRunning: () => true,
            isWaitingForUser: () => false,
            runsCommand: async () => false,
            onStalled: () => { stalled++; },
        });
        await wait(50);
        expect(stalled, 'not armed before the first output').to.equal(0);
        watch.pushStdout('{"type":"text"}\n');
        await wait(10);
        watch.pushStdout('{"type":"step_finish"}\n');
        await wait(10);
        expect(stalled, 'output keeps it alive').to.equal(0);
        await wait(40);
        expect(stalled).to.equal(1);
        watch.stop();
    });

    it('keeps waiting while a command runs, the user is asked, or the tree cannot be read', async () => {
        for (const options of [
            { runsCommand: async (_silent: number): Promise<boolean | undefined> => true, waiting: false },
            { runsCommand: async (_silent: number): Promise<boolean | undefined> => undefined, waiting: false },
            { runsCommand: async (_silent: number): Promise<boolean | undefined> => false, waiting: true },
        ]) {
            let stalled = 0;
            const watch = startOpencodeMidTurnStallWatch({
                timeoutMs: 15,
                isRunning: () => true,
                isWaitingForUser: () => options.waiting,
                runsCommand: options.runsCommand,
                onStalled: () => { stalled++; },
            });
            watch.pushStdout('{"type":"text"}\n');
            await wait(60);
            expect(stalled).to.equal(0);
            watch.stop();
        }
    });

    it('does nothing once stopped or when the run already ended', async () => {
        let stalled = 0;
        let running = true;
        const watch = startOpencodeMidTurnStallWatch({
            timeoutMs: 15,
            isRunning: () => running,
            isWaitingForUser: () => false,
            runsCommand: async () => false,
            onStalled: () => { stalled++; },
        });
        watch.pushStdout('x\n');
        running = false;
        await wait(40);
        expect(stalled).to.equal(0);
        running = true;
        watch.pushStdout('x\n');
        watch.stop();
        await wait(40);
        expect(stalled).to.equal(0);
    });
});
