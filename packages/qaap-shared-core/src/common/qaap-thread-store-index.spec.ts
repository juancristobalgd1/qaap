// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from './qaap-agent-conversation-client';
import type { QaapDerivedMap } from './qaap-derived-map';
import { QaapThreadStore, sortConversationSummaries } from './qaap-thread-store';

type Summary = QaapAgentConversationSummaryDTO;

/** The fields the indexes are built from. An edit in place would go unnoticed, so this stops compiling if one loses `readonly`. */
type IndexedSummary = Pick<Summary, 'id' | 'cwd' | 'status' | 'updatedAt' | 'parentConversationId' | 'parallelBaseCwd' | 'linkedWorktreeSourceCwd'>;
type Identical<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const INDEXED_FIELDS_ARE_READONLY: Identical<IndexedSummary, Readonly<IndexedSummary>> = true;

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

    scanByCwdBasename(basename: string): Summary[] {
        const expected = basename.toLowerCase();
        return this.scanAll().filter(summary => {
            const normalized = normalizeCwd(summary.cwd).toLowerCase();
            return (normalized.split('/').pop() ?? '') === expected;
        });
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

    /** A writer added later, which knows nothing about the indexes. */
    write(): QaapDerivedMap<string, Summary, unknown> {
        return this.summariesById;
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

/** Same objects in the same order. Stricter than a deep comparison, and cheap enough for thousands of rounds on a slow CI machine. */
function expectSame(actual: readonly Summary[], expected: readonly Summary[], context: string): void {
    if (actual.length !== expected.length || actual.some((summary, index) => summary !== expected[index])) {
        expect(actual.map(summary => summary.id), context).to.deep.equal(expected.map(summary => summary.id));
        expect.fail(`${context}: same ids, different summary objects`);
    }
}

describe('qaap-thread-store summary indexes', () => {
    it('answer what a scan of every summary answered, through snapshots, upserts, renames and removals', function (): void {
        // Thousands of rounds: a loaded CI machine may need more than the default 2 s.
        this.timeout(10_000);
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
                expectSame(store.listAllSummaries(), all, context);
                expectSame(store.listStreamingSummaries(), all.filter(summary => summary.status === 'streaming'), context);
                for (const cwd of [...PROJECTS, ...WORKTREES]) {
                    expectSame(store.getVariantsForBaseCwd(cwd + '/'), store.scanVariants(cwd), context);
                    const base = normalizeCwd(cwd).split('/').pop() ?? '';
                    expectSame(store.listSummariesByCwdBasename(base.toUpperCase()), store.scanByCwdBasename(base), context);
                }
                const own = all.filter(() => random(4) === 0);
                const expected = store.scanHelpers(own);
                helpersSeen += expected.length;
                expectSame(store.listDelegatedHelpersOf(own), expected, context);
            }
        }
        expect(helpersSeen).to.be.greaterThan(1000);
    });

    it('cannot be left stale by a writer that only writes the map', () => {
        expect(INDEXED_FIELDS_ARE_READONLY).to.equal(true);
        const store = new OracleStore();
        const random = randomizer(11);
        for (let i = 0; i < 20; i++) {
            store.upsertSummary(randomSummary(random, `c${i}`));
        }
        const check = (): void => {
            expect(store.listAllSummaries()).to.deep.equal(store.scanAll());
            for (const cwd of [...PROJECTS, ...WORKTREES]) {
                expect(store.getVariantsForBaseCwd(cwd)).to.deep.equal(store.scanVariants(cwd));
                const base = normalizeCwd(cwd).split('/').pop() ?? '';
                expect(store.listSummariesByCwdBasename(base)).to.deep.equal(store.scanByCwdBasename(base));
            }
        };
        check();
        store.write().set('late', { ...randomSummary(random, 'late'), parallelBaseCwd: PROJECTS[0], updatedAt: 99 });
        check();
        store.write().delete('late');
        check();
        store.write().clear();
        check();
        expect(store.listAllSummaries()).to.deep.equal([]);
    });

    it('hands out copies a caller may reorder or empty', () => {
        const store = new OracleStore();
        const random = randomizer(7);
        for (let i = 0; i < 40; i++) {
            store.upsertSummary(randomSummary(random, `c${i}`));
        }
        for (const read of [
            () => store.listAllSummaries(),
            () => store.getVariantsForBaseCwd(PROJECTS[0]),
            () => store.listSummariesByCwdBasename('a'),
        ]) {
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

    it('builds the cwd-basename index lazily once per derived generation, with O(C) cwd reads across many projects', () => {
        const store = new QaapThreadStore();
        let cwdReads = 0;
        const projects = Array.from({ length: 50 }, (_, i) => `/w/repos/p${i}`);
        const worktrees = Array.from({ length: 500 }, (_, i) => `/tmp/wt/w-${i}`);
        const groups = [
            ...projects.map((cwd, p) => ({
                cwd,
                conversations: Array.from({ length: 4 }, (_, k): Summary => {
                    const summary: Summary = {
                        id: `p-${p}-${k}`, cwd, agentId: 'claude', title: 't', status: 'idle',
                        createdAt: k, updatedAt: p * 10 + k, messageCount: 1,
                    };
                    Object.defineProperty(summary, 'cwd', { get: () => { cwdReads++; return cwd; }, enumerable: true });
                    return summary;
                }),
            })),
            ...worktrees.map((cwd, i) => {
                const summary: Summary = {
                    id: `wt-${i}`, cwd, parallelBaseCwd: projects[i % projects.length],
                    agentId: 'claude', title: 'wt', status: 'idle',
                    createdAt: i, updatedAt: i, messageCount: 1,
                };
                Object.defineProperty(summary, 'cwd', { get: () => { cwdReads++; return cwd; }, enumerable: true });
                return { cwd, conversations: [summary] };
            }),
        ];
        store.applySummarySnapshot(groups);
        // Calling listAllSummaries() must not eagerly build the basename index.
        const totalSummaries = store.listAllSummaries().length;
        expect(totalSummaries).to.equal(700);
        expect(cwdReads).to.equal(0);

        // Querying 300 projects (50 busy + 250 empty) reads each summary's cwd exactly once.
        let matched = 0;
        for (let i = 0; i < 50; i++) {
            matched += store.listSummariesByCwdBasename(`P${i}`).length;
        }
        for (let i = 0; i < 250; i++) {
            matched += store.listSummariesByCwdBasename(`empty-${i}`).length;
        }
        expect(matched).to.equal(200);
        expect(cwdReads).to.equal(totalSummaries);

        // Repeating the 300 queries without a mutation does zero additional cwd reads.
        for (let i = 0; i < 50; i++) {
            store.listSummariesByCwdBasename(`p${i}`);
        }
        for (let i = 0; i < 250; i++) {
            store.listSummariesByCwdBasename(`empty-${i}`);
        }
        expect(cwdReads).to.equal(totalSummaries);
    });
});
