// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    AgentProcessRow,
    buildAgentDescendantSnapshot,
    descendantRows,
    descendantSignalTargets,
    parseProcessTable,
    survivingAgentDescendants,
} from './qaap-agent-process-descendants';

const START = 'Tue Dec 22 10:48:51 2026';
/** The backend process in these fixtures. */
const BACKEND = 900;

function row(pid: number, ppid: number, pgid: number, startedAt: string = START): AgentProcessRow {
    return { pid, ppid, pgid, startedAt };
}

/** The table of one agent (500, its own group) with a child in the same group, a child in its own group, and that child's child. */
function agentTable(): AgentProcessRow[] {
    return [
        row(BACKEND, 1, BACKEND),
        row(500, BACKEND, 500),
        row(501, 500, 500),
        row(502, 500, 502),
        row(503, 502, 502),
        // Not the agent's: a detached orphan, a background job and a preview the backend started, and an unrelated process.
        row(700, 1, 700),
        row(905, BACKEND, 905),
        row(910, BACKEND, 910),
        row(42, 1, 42),
    ];
}

describe('qaap-agent-process-descendants: parsing', () => {

    it('parses macOS output and procps output alike, keeping the start time whole', () => {
        const macos = [
            '    1     0     1 Sat Dec 12 13:11:48 2026',
            '  104     1   104 Tue Dec 22 10:48:51 2026',
        ].join('\n');
        const procps = [
            '      1       0       1 Sat Dec  2 13:11:48 2026',
            '    104       1     104 Tue Dec 22 10:48:51 2026',
        ].join('\n');
        expect(parseProcessTable(macos)).to.deep.equal([
            row(1, 0, 1, 'Sat Dec 12 13:11:48 2026'),
            row(104, 1, 104, 'Tue Dec 22 10:48:51 2026'),
        ]);
        expect(parseProcessTable(procps)).to.deep.equal([
            row(1, 0, 1, 'Sat Dec  2 13:11:48 2026'),
            row(104, 1, 104, 'Tue Dec 22 10:48:51 2026'),
        ]);
    });

    it('skips blank and malformed lines instead of failing the stop', () => {
        const text = ['', 'garbage line', '  12 34', '  13  1  13 Tue Dec 22 10:48:51 2026', '   '].join('\n');
        expect(parseProcessTable(text)).to.deep.equal([row(13, 1, 13, 'Tue Dec 22 10:48:51 2026')]);
    });
});

describe('qaap-agent-process-descendants: tree', () => {

    it('finds the descendants by ppid, not the root, not the orphans, not the backend or its jobs', () => {
        const members = descendantRows(agentTable(), [500]).map(member => member.pid);
        expect(members.sort((a, b) => a - b)).to.deep.equal([501, 502, 503]);
    });

    it('never includes pid 1 or pid 0 when they are asked for as roots', () => {
        expect(descendantRows(agentTable(), [1])).to.deep.equal([]);
        expect(descendantRows(agentTable(), [0])).to.deep.equal([]);
    });

    it('builds an empty snapshot for pid 1 and for this process, so they never fan out', () => {
        expect(buildAgentDescendantSnapshot(agentTable(), 1).members).to.deep.equal([]);
        expect(buildAgentDescendantSnapshot(agentTable(), process.pid).members).to.deep.equal([]);
    });

    it('records the root group, so the agent group is left to the group signal', () => {
        const snapshot = buildAgentDescendantSnapshot(agentTable(), 500);
        expect(snapshot.rootPgid).to.equal(500);
    });
});

describe('qaap-agent-process-descendants: signal targets', () => {

    it('signals a foreign group as a group when its leader and every process in it are descendants', () => {
        const snapshot = buildAgentDescendantSnapshot(agentTable(), 500);
        expect(descendantSignalTargets(snapshot, BACKEND)).to.deep.equal([-502]);
    });

    it('signals by pid, not by group, when the group also holds a process that is not a descendant', () => {
        const table = [...agentTable(), row(504, 1, 502)];
        const snapshot = buildAgentDescendantSnapshot(table, 500);
        expect(descendantSignalTargets(snapshot, BACKEND).sort((a, b) => a - b)).to.deep.equal([502, 503]);
    });

    it('never reaches the backend group, even when a descendant sits in it', () => {
        const table = [...agentTable(), row(506, 500, BACKEND)];
        const snapshot = buildAgentDescendantSnapshot(table, 500);
        expect(descendantSignalTargets(snapshot, BACKEND)).to.deep.equal([-502]);
    });

    it('uses no group signal when the backend group is unknown, because it cannot be ruled out', () => {
        const table = agentTable().filter(entry => entry.pid !== BACKEND);
        const snapshot = buildAgentDescendantSnapshot(table, 500);
        expect(descendantSignalTargets(snapshot, BACKEND).sort((a, b) => a - b)).to.deep.equal([502, 503]);
    });

    it('never targets pid 0, pid 1, the backend, or the orphan and job processes', () => {
        const snapshot = buildAgentDescendantSnapshot(agentTable(), 500);
        const targets = descendantSignalTargets(snapshot, BACKEND).map(Math.abs);
        for (const forbidden of [0, 1, BACKEND, 700, 905, 910, 42]) {
            expect(targets).to.not.include(forbidden);
        }
    });
});

describe('qaap-agent-process-descendants: pid reuse and survivors', () => {

    it('does not count a reused pid as a survivor', () => {
        const snapshot = buildAgentDescendantSnapshot([row(500, BACKEND, 500), row(501, 500, 500)], 500);
        // pid 501 now belongs to another process that started later, under a fresh parent.
        const fresh = [row(501, 1, 501, 'Tue Dec 22 11:00:00 2026'), row(800, 501, 800)];
        const survivors = survivingAgentDescendants(snapshot, fresh);
        expect(survivors.members).to.deep.equal([]);
    });

    it('keeps the members still running and adds the children they forked after the snapshot', () => {
        const snapshot = buildAgentDescendantSnapshot([row(500, BACKEND, 500), row(502, 500, 502), row(503, 502, 502)], 500);
        // 503 has exited; 502 survives and forked 510 after the snapshot. The leader 500 is gone.
        const fresh = [row(502, 1, 502), row(510, 502, 510), row(42, 1, 42)];
        const survivors = survivingAgentDescendants(snapshot, fresh);
        expect(survivors.members.map(member => member.pid).sort((a, b) => a - b)).to.deep.equal([502, 510]);
        expect(survivors.rootPgid).to.equal(500);
    });

    it('keeps a member that outlived its parent, re-parented to init, and drops the parent once it is gone', () => {
        const snapshot = buildAgentDescendantSnapshot([row(500, BACKEND, 500), row(502, 500, 502), row(503, 502, 502)], 500);
        const fresh = [row(503, 1, 502)];
        const survivors = survivingAgentDescendants(snapshot, fresh);
        expect(survivors.members.map(member => member.pid)).to.deep.equal([503]);
    });
});
