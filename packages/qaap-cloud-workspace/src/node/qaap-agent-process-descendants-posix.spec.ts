// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { ChildProcess, spawn, spawnSync } from 'child_process';
import {
    readProcessTable,
    refreshAgentDescendantSnapshot,
    signalAgentDescendants,
    takeAgentDescendantSnapshot,
} from './qaap-agent-process-descendants';
import { signalAgentProcessTree } from './qaap-agent-process-signal';

/**
 * A real POSIX stop. The agent stand-in is a detached node leader (its own group, like an agent process) that starts
 * a shell command in its own group, as OpenCode does for each shell command it runs.
 */
const LEADER_SCRIPT = [
    "const { spawn } = require('child_process');",
    "spawn('sh', ['-c', process.argv[1]], { detached: true, stdio: 'inherit' });",
    'setInterval(() => undefined, 1000);',
].join('');

/** Starts a detached leader running `command` under `sh -c`, and returns it with its stdout. */
function startLeader(command: string): { leader: ChildProcess; output: () => string } {
    const leader = spawn(process.execPath, ['-e', LEADER_SCRIPT, command], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    leader.stdout?.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
    });
    return { leader, output: () => output };
}

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

async function delay(ms: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error(`timed out waiting for ${what}`);
        }
        await delay(50);
    }
}

describe('qaap-agent-process-descendants (POSIX processes)', function (): void {
    this.timeout(20_000);

    /** Every pid a test may have started; killed in afterEach so no process outlives its spec. */
    let startedPids: number[];
    let leaders: ChildProcess[];

    before(function (): void {
        if (process.platform === 'win32' || !readProcessTable()) {
            this.skip();
        }
    });

    beforeEach(() => {
        startedPids = [];
        leaders = [];
    });

    afterEach(() => {
        for (const leader of leaders) {
            if (leader.pid !== undefined) {
                try {
                    process.kill(-leader.pid, 'SIGKILL');
                } catch {
                    // already gone
                }
            }
        }
        for (const pid of startedPids) {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {
                // already gone
            }
        }
    });

    /** A process that is no longer the agent's: started by a short-lived node, which exits and leaves it re-parented to init. */
    function startOrphan(): number {
        const orphanScript = [
            "const { spawn } = require('child_process');",
            "const c = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });",
            'c.unref();',
            'process.stdout.write(String(c.pid));',
        ].join(' ');
        const result = spawnSync(process.execPath, ['-e', orphanScript], { encoding: 'utf8' });
        const pid = Number(result.stdout);
        expect(pid).to.be.greaterThan(1);
        startedPids.push(pid);
        return pid;
    }

    it('stops the agent, its own-group command, and nothing that was already detached', async () => {
        const orphan = startOrphan();
        // The leader runs `sh -c 'sleep 30'`, the command shape OpenCode starts.
        const { leader } = startLeader('sleep 30');
        leaders.push(leader);
        await waitFor(() => (readProcessTable() ?? []).some(entry => entry.ppid === leader.pid), 'the command to start');
        await delay(300);

        const snapshot = takeAgentDescendantSnapshot(leader.pid!);
        expect(snapshot, 'a process table is needed for this spec').to.not.equal(undefined);
        const commands = snapshot!.members;
        expect(commands.length).to.be.greaterThan(0);
        // Its own group: the command leads a group of its own, which the agent group signal alone would not reach.
        const shell = commands.find(member => member.ppid === leader.pid)!;
        expect(shell.pgid).to.equal(shell.pid);
        startedPids.push(...commands.map(member => member.pid));

        const exited = new Promise<void>(resolve => leader.once('exit', () => resolve()));
        signalAgentProcessTree(leader, 'SIGTERM');
        signalAgentDescendants(snapshot!, 'SIGTERM', undefined);
        await exited;

        await waitFor(() => commands.every(member => !isAlive(member.pid)), 'the command to die on SIGTERM');
        expect(isAlive(orphan), 'a process detached before the stop must survive').to.equal(true);
    });

    it('SIGKILLs a command that ignores SIGTERM after the agent leader has already exited', async () => {
        // The trap is set before the command prints `ready`, and `exec` makes the sleep the process itself.
        const { leader, output } = startLeader("trap '' TERM; echo ready; exec sleep 30");
        leaders.push(leader);
        await waitFor(() => output().includes('ready'), 'the command to print ready');

        const snapshot = takeAgentDescendantSnapshot(leader.pid!);
        expect(snapshot).to.not.equal(undefined);
        const commands = snapshot!.members;
        expect(commands.length).to.be.greaterThan(0);
        startedPids.push(...commands.map(member => member.pid));

        const exited = new Promise<void>(resolve => leader.once('exit', () => resolve()));
        signalAgentProcessTree(leader, 'SIGTERM');
        signalAgentDescendants(snapshot!, 'SIGTERM', undefined);
        await exited;

        // The command ignored SIGTERM and its parent is gone: it is re-parented, so only the snapshot can find it.
        await delay(300);
        expect(commands.every(member => isAlive(member.pid)), 'the command ignores SIGTERM').to.equal(true);

        const survivors = refreshAgentDescendantSnapshot(snapshot!);
        expect(survivors, 'the process table can be read at escalation').to.not.equal(undefined);
        expect(survivors!.members.map(member => member.pid)).to.include.members(commands.map(member => member.pid));
        signalAgentDescendants(survivors!, 'SIGKILL', undefined);

        await waitFor(() => commands.every(member => !isAlive(member.pid)), 'the command to die on SIGKILL');
    });
});
