// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from './qaap-agent-conversation-client';
import { QaapThreadStore, sortConversationSummaries } from './qaap-thread-store';

type Summary = QaapAgentConversationSummaryDTO;

function normalizeCwd(cwd: string): string {
    let normalized = cwd.replace(/\\/g, '/');
    while (normalized.length > 1 && normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }
    return normalized;
}

/** The scans the indexes replaced, kept as the oracle. */
class OracleStore extends QaapThreadStore {
    scanAll(): Summary[] {
        return sortConversationSummaries([...this.summariesById.values()]);
    }

    scanVariants(baseCwd: string): Summary[] {
        const normalized = normalizeCwd(baseCwd);
        const variants: Summary[] = [];
        for (const summary of this.summariesById.values()) {
            const source = summary.parallelBaseCwd ?? summary.linkedWorktreeSourceCwd;
            if (source && normalizeCwd(source) === normalized) {
                variants.push(summary);
            }
        }
        return sortConversationSummaries(variants);
    }

    scanHelpers(conversations: readonly Summary[]): Summary[] {
        const all = this.scanAll();
        const ids = new Set(conversations.map(summary => summary.id));
        const found: Summary[] = [];
        let added = true;
        while (added) {
            added = false;
            for (const summary of all) {
                if (!ids.has(summary.id) && summary.parallelBaseCwd && summary.parentConversationId && ids.has(summary.parentConversationId)) {
                    ids.add(summary.id);
                    found.push(summary);
                    added = true;
                }
            }
        }
        return found;
    }

    ids(): string[] {
        return [...this.summariesById.keys()];
    }
}

const PROJECTS = ['/w/repos/a', '/w/repos/b', '/w/repos/c', '/w/repos/empty'];
const WORKTREES = ['/w/.worktrees/1', '/w/.worktrees/2', '/w/.worktrees/3'];

function randomizer(seed: number): (bound: number) => number {
    let state = seed;
    return bound => {
        state = (state * 48271) % 2147483647;
        return state % bound;
    };
}

function randomSummary(random: (bound: number) => number, id: string): Summary {
    const worktree = random(3) === 0;
    const linked = !worktree && random(8) === 0;
    const cwd = worktree || linked ? WORKTREES[random(WORKTREES.length)] : PROJECTS[random(3)] + (random(6) === 0 ? '/' : '');
    // Sources include worktrees: a helper delegated from a task in a worktree is no variant of the project.
    const source = random(4) === 0 ? WORKTREES[random(WORKTREES.length)] : PROJECTS[random(3)];
    return {
        id,
        cwd,
        agentId: 'claude',
        title: `Task ${random(1000)}`,
        status: (['idle', 'streaming', 'settled', 'failed'] as const)[random(4)],
        createdAt: random(10),
        // A small range, so equal sort keys are common.
        updatedAt: random(12),
        messageCount: random(3),
        ...(worktree ? { parallelBaseCwd: source } : {}),
        ...(linked ? { linkedWorktreeSourceCwd: source + '/' } : {}),
        ...(random(2) === 0 ? { parentConversationId: `c${random(30)}` } : {}),
        ...(random(8) === 0 ? { archived: true } : {}),
    };
}

describe('qaap-thread-store summary indexes', () => {
    it('answer what a scan of every summary answered, through snapshots, upserts, renames and removals', () => {
        let helpersSeen = 0;
        for (let seed = 1; seed <= 200; seed++) {
            const random = randomizer(seed);
            const store = new OracleStore();
            for (let step = 0; step < 80; step++) {
                const action = random(10);
                const known = store.ids();
                if (action === 0) {
                    const summaries = Array.from({ length: random(30) }, (_, i) => randomSummary(random, `c${i}`));
                    store.applySummarySnapshot([...PROJECTS, ...WORKTREES].map(cwd => ({
                        cwd, conversations: summaries.filter(summary => normalizeCwd(summary.cwd) === cwd),
                    })));
                } else if (action <= 5 || known.length === 0) {
                    store.upsertSummary(randomSummary(random, `c${random(30)}`));
                } else if (action <= 7) {
                    const current = store.getSummary(known[random(known.length)])!;
                    store.upsertSummary({ ...current, title: `Renamed ${step}`, updatedAt: current.updatedAt + random(3) });
                } else {
                    const current = store.getSummary(known[random(known.length)])!;
                    store.removeSummary(current.id, random(5) === 0 ? '/elsewhere' : current.cwd);
                }
                // Not after every step, so changes also pile up on an index that was never read.
                if (random(3) === 0) {
                    continue;
                }
                const context = `seed ${seed} step ${step}`;
                const all = store.scanAll();
                expect(store.listAllSummaries(), context).to.deep.equal(all);
                expect(store.listStreamingSummaries(), context).to.deep.equal(all.filter(summary => summary.status === 'streaming'));
                for (const cwd of [...PROJECTS, ...WORKTREES]) {
                    expect(store.getVariantsForBaseCwd(cwd + '/'), context).to.deep.equal(store.scanVariants(cwd));
                }
                const own = all.filter(() => random(4) === 0);
                const expected = store.scanHelpers(own);
                helpersSeen += expected.length;
                expect(store.listDelegatedHelpersOf(own).map(s => s.id), context).to.deep.equal(expected.map(s => s.id));
            }
        }
        expect(helpersSeen).to.be.greaterThan(1000);
    });

    it('hands out copies a caller may reorder or empty', () => {
        const store = new OracleStore();
        const random = randomizer(7);
        for (let i = 0; i < 40; i++) {
            store.upsertSummary(randomSummary(random, `c${i}`));
        }
        for (const read of [() => store.listAllSummaries(), () => store.getVariantsForBaseCwd(PROJECTS[0])]) {
            const before = read().map(summary => summary.id);
            read().reverse().splice(0);
            expect(read().map(summary => summary.id)).to.deep.equal(before);
        }
    });

    it('reads every summary a fixed number of times however many projects ask', () => {
        const store = new QaapThreadStore();
        let reads = 0;
        const count = 300;
        const projects = Array.from({ length: 50 }, (_, i) => `/w/repos/p${i}`);
        const conversations = Array.from({ length: count }, (_, i): Summary => {
            const summary: Summary = {
                id: `c${i}`, cwd: projects[i % projects.length], agentId: 'claude', title: 't', status: 'idle',
                createdAt: i, updatedAt: i, messageCount: 1,
            };
            Object.defineProperty(summary, 'parallelBaseCwd', { get: () => { reads++; return undefined; }, enumerable: true });
            return summary;
        });
        store.applySummarySnapshot(projects.map(cwd => ({ cwd, conversations: conversations.filter(c => c.cwd === cwd) })));
        for (const cwd of projects) {
            store.getVariantsForBaseCwd(cwd);
            store.listDelegatedHelpersOf(store.getSummariesForCwd(cwd));
        }
        expect(reads).to.be.at.most(3 * count);
    });
});
