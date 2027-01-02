// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '../common/qaap-agent-conversation-client';
import { QaapThreadStore } from '../common/qaap-thread-store';
import { cwdMatchesProject } from './mobile-projects-active-tasks';
import { sortConversations } from './mobile-projects-conversations';
import type { MobileProjectsConversationsContext } from './mobile-projects-conversations-context';
import { findConversationsForProjectExtracted } from './mobile-projects-conversations-render';

interface LookupProject {
    readonly name: string;
    readonly github?: { readonly owner: string; readonly name: string };
}

const PROJECTS: LookupProject[] = [
    { name: 'api', github: { owner: 'acme', name: 'api' } },
    // Same repository name under a different owner.
    { name: 'api', github: { owner: 'other', name: 'api' } },
    // No GitHub identity: matched by the folder name only.
    { name: 'Ünïcode-Repo' },
    { name: 'web', github: { owner: 'acme', name: 'web' } },
    { name: 'Mixed-Case', github: { owner: 'Acme', name: 'Mixed-Case' } },
    { name: 'no-match' },
];

const CWD_POOL: readonly string[] = [
    '/home/qaap/repos/users/alice/acme/api',
    '/home/qaap/repos/users/alice/acme/api/',
    '/home/qaap/repos/users/alice/acme/api//',
    'C:\\Users\\alice\\repos\\acme\\API',
    'C:\\Users\\alice\\repos\\Acme\\Api\\',
    '/home/qaap/repos/users/alice/other/api',
    '/home/qaap/repos/acme/api',
    '/srv/mirror/repos/acme/api',
    '/srv/mirror/acme/api',
    '/home/qaap/repos/users/alice/acme/web',
    '/home/qaap/repos/users/alice/acme/web-old',
    '/home/qaap/café/Ünïcode-Repo',
    '/home/qaap/café/ünïcode-repo/',
    '/home/qaap/repos/users/alice/acme/mixed-case',
    '/home/qaap/repos/users/alice/acme/Mixed-Case',
    '/home/qaap/repos/users/alice/acme/api-extra',
    '',
    '/',
];

function summary(id: string, cwd: string, updatedAt: number, status: QaapAgentConversationSummaryDTO['status'] = 'idle'): QaapAgentConversationSummaryDTO {
    return { id, cwd, status, updatedAt, createdAt: updatedAt, agentId: 'codex', title: id, messageCount: 1 };
}

function contextOf(summaries: readonly QaapAgentConversationSummaryDTO[]): MobileProjectsConversationsContext {
    return { threadStore: { listAllSummaries: () => [...summaries] } } as unknown as MobileProjectsConversationsContext;
}

/** The lookup before the per-cwd memo: the predicate on every summary, then the same sort. */
function referenceFind(summaries: readonly QaapAgentConversationSummaryDTO[], project: LookupProject): QaapAgentConversationSummaryDTO[] {
    return sortConversations(summaries.filter(candidate => cwdMatchesProject(candidate.cwd, project)));
}

/** Small deterministic PRNG (mulberry32) so that failures are reproducible. */
function seededRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

function generateSummaries(random: () => number): QaapAgentConversationSummaryDTO[] {
    const count = Math.floor(random() * 26);
    const statuses: QaapAgentConversationSummaryDTO['status'][] = ['idle', 'streaming', 'settled', 'failed'];
    // A small set of timestamps creates many ties, so the stable order is exercised.
    const timestamps = [1000, 2000, 2000, 3000];
    const summaries: QaapAgentConversationSummaryDTO[] = [];
    for (let index = 0; index < count; index++) {
        const cwd = CWD_POOL[Math.floor(random() * CWD_POOL.length)];
        const updatedAt = timestamps[Math.floor(random() * timestamps.length)];
        const status = statuses[Math.floor(random() * statuses.length)];
        summaries.push(summary(`c-${index}`, cwd, updatedAt, status));
    }
    return summaries;
}

describe('MobileProjectsConversations project lookup', () => {

    it('matches the filter-then-sort reference for generated data, in the same order', () => {
        for (let seed = 1; seed <= 150; seed++) {
            const summaries = generateSummaries(seededRandom(seed));
            for (const project of PROJECTS) {
                const actual = findConversationsForProjectExtracted(contextOf(summaries), project);
                const expected = referenceFind(summaries, project);
                expect(actual, `seed ${seed}, project ${project.name}`).to.deep.equal(expected);
            }
        }
    });

    it('covers the tricky identity cases of the predicate', () => {
        const summaries = CWD_POOL.map((cwd, index) => summary(`cwd-${index}`, cwd, 1000 + index));
        const matchedIds = (project: LookupProject): string[] => findConversationsForProjectExtracted(contextOf(summaries), project).map(candidate => candidate.id);
        // Trailing slashes, Windows backslashes, case and the /repos/owner/name or /owner/name suffixes do not change the identity.
        expect(matchedIds(PROJECTS[0])).to.include.members(['cwd-0', 'cwd-1', 'cwd-2', 'cwd-3', 'cwd-4', 'cwd-6', 'cwd-7', 'cwd-8']);
        // The folder name alone is enough (existing predicate), so another owner's "api" folder is matched too.
        expect(matchedIds(PROJECTS[0])).to.include('cwd-5');
        expect(matchedIds(PROJECTS[1])).to.include('cwd-5');
        // A longer folder name is not the project, even with the same prefix.
        expect(matchedIds(PROJECTS[0])).to.not.include('cwd-15');
        // Unicode folder names compare case-insensitively.
        // Newest first: updatedAt is 1000 + index in this fixture.
        expect(matchedIds(PROJECTS[2])).to.deep.equal(['cwd-12', 'cwd-11']);
        // Case-insensitive folder name and owner/name suffix both match.
        expect(matchedIds(PROJECTS[4])).to.deep.equal(['cwd-14', 'cwd-13']);
        // Empty cwd and root never match a project.
        expect(matchedIds(PROJECTS[5])).to.deep.equal([]);
        expect(matchedIds(PROJECTS[0])).to.not.include('cwd-16');
        expect(matchedIds(PROJECTS[0])).to.not.include('cwd-17');
    });

    it('sees an in-place mutation of a summary cwd on the next call', () => {
        const target = summary('moving', '/home/qaap/repos/users/alice/acme/web', 5000);
        const summaries = [target, summary('api-one', '/home/qaap/repos/users/alice/acme/api', 4000)];
        const apiProject = PROJECTS[0];

        expect(findConversationsForProjectExtracted(contextOf(summaries), apiProject).map(candidate => candidate.id)).to.deep.equal(['api-one']);

        (target as { cwd: string }).cwd = '/home/qaap/repos/users/alice/acme/api/';
        const afterMove = findConversationsForProjectExtracted(contextOf(summaries), apiProject);
        expect(afterMove).to.deep.equal(referenceFind(summaries, apiProject));
        expect(afterMove.map(candidate => candidate.id)).to.deep.equal(['moving', 'api-one']);

        (target as { cwd: string }).cwd = '/home/qaap/repos/users/alice/acme/web';
        expect(findConversationsForProjectExtracted(contextOf(summaries), apiProject).map(candidate => candidate.id)).to.deep.equal(['api-one']);
    });

    it('keeps the input order for equal updatedAt values', () => {
        const apiCwd = '/home/qaap/repos/users/alice/acme/api';
        const summaries = ['e-3', 'e-1', 'e-4', 'e-2'].map(id => summary(id, apiCwd, 7000));
        const result = findConversationsForProjectExtracted(contextOf(summaries), PROJECTS[0]);
        expect(result.map(candidate => candidate.id)).to.deep.equal(['e-3', 'e-1', 'e-4', 'e-2']);
        expect(result).to.deep.equal(referenceFind(summaries, PROJECTS[0]));
    });

    it('evaluates the project predicate once per distinct cwd, and again on the next call', () => {
        const apiCwd = '/home/qaap/repos/users/alice/acme/api';
        const otherCwd = '/home/qaap/repos/users/alice/acme/web';
        const rootCwd = '/home/qaap/repos/users/alice/acme/no-match';
        const summaries = [
            summary('a1', apiCwd, 1000),
            summary('a2', apiCwd, 1100),
            summary('a3', apiCwd, 1200),
            summary('b1', otherCwd, 1300),
            summary('b2', otherCwd, 1400),
            summary('c1', rootCwd, 1500),
        ];
        const evaluatedCwds: string[] = [];
        const moduleExports = require('./mobile-projects-active-tasks') as Record<string, unknown>;
        const original = moduleExports.cwdMatchesProject as typeof cwdMatchesProject;
        moduleExports.cwdMatchesProject = (cwd: string, project: LookupProject): boolean => {
            evaluatedCwds.push(cwd);
            return original(cwd, project);
        };
        try {
            findConversationsForProjectExtracted(contextOf(summaries), PROJECTS[0]);
            expect(evaluatedCwds).to.deep.equal([apiCwd, otherCwd, rootCwd]);

            // Nothing is memoized across calls: the next call evaluates each distinct cwd again.
            evaluatedCwds.length = 0;
            const second = findConversationsForProjectExtracted(contextOf(summaries), PROJECTS[0]);
            expect(evaluatedCwds).to.deep.equal([apiCwd, otherCwd, rootCwd]);
            expect(second.map(candidate => candidate.id)).to.deep.equal(['a3', 'a2', 'a1']);
        } finally {
            moduleExports.cwdMatchesProject = original;
        }
    });
});

describe('MobileProjectsConversations project lookup with QaapThreadStore basename index', () => {
    const ADVERSARIAL_PROJECTS: LookupProject[] = [
        ...PROJECTS,
        // github.name differs from project.name (must fall back and still match both conditions).
        { name: 'Display-Api', github: { owner: 'acme', name: 'api' } },
        { name: 'api', github: { owner: 'acme', name: 'web' } },
        // github.name differs only in case (qualifies for fast path).
        { name: 'API', github: { owner: 'Acme', name: 'api' } },
        // Slash / backslash / empty edge cases (must fall back cleanly).
        { name: 'sub/api', github: { owner: 'acme', name: 'sub/api' } },
        { name: 'api', github: { owner: 'acme', name: 'sub/api' } },
        { name: 'other', github: { owner: 'acme', name: 'sub/api' } },
        { name: 'acme\\api', github: { owner: 'acme', name: 'acme\\api' } },
        { name: '' },
        { name: '', github: { owner: 'acme', name: '' } },
        // Object.prototype property names must not collide in the basename Map.
        { name: 'constructor' },
        { name: '__proto__' },
        { name: 'toString', github: { owner: 'acme', name: 'toString' } },
        // Unicode with case folding.
        { name: 'Σ-Repo', github: { owner: 'acme', name: 'σ-repo' } },
    ];

    const ADVERSARIAL_CWDS: readonly string[] = [
        ...CWD_POOL,
        'C:\\Repo\\Foo\\',
        'C:\\Repo\\API\\\\',
        'C:\\',
        '///',
        '/home/qaap/repos/acme/sub/api',
        '/home/qaap/repos/acme/sub/api/',
        '/home/qaap/repos/other/sub/api',
        '/home/qaap/repos/acme/display-api',
        '/home/qaap/repos/acme/constructor',
        '/home/qaap/repos/acme/toString/',
        '/home/qaap/repos/acme/σ-repo',
        '/tmp/qaap-worktrees/wt-0',
        '/tmp/qaap-worktrees/wt-1/',
    ];

    function storeContext(store: QaapThreadStore): MobileProjectsConversationsContext {
        return { threadStore: store } as unknown as MobileProjectsConversationsContext;
    }

    function seedStoreFromSummaries(summaries: readonly QaapAgentConversationSummaryDTO[]): QaapThreadStore {
        const store = new QaapThreadStore();
        const byCwd = new Map<string, QaapAgentConversationSummaryDTO[]>();
        for (const item of summaries) {
            const bucket = byCwd.get(item.cwd);
            if (bucket) {
                bucket.push(item);
            } else {
                byCwd.set(item.cwd, [item]);
            }
        }
        store.applySummarySnapshot([...byCwd.entries()].map(([cwd, conversations]) => ({ cwd, conversations })));
        return store;
    }

    it('matches the filter-then-sort reference across normal and adversarial projects and cwds', () => {
        const statuses: QaapAgentConversationSummaryDTO['status'][] = ['idle', 'streaming', 'settled', 'failed'];
        const timestamps = [1000, 2000, 2000, 3000];
        for (let seed = 1; seed <= 150; seed++) {
            const random = seededRandom(seed + 10_000);
            const count = Math.floor(random() * 32);
            const generated: QaapAgentConversationSummaryDTO[] = [];
            for (let index = 0; index < count; index++) {
                const cwd = ADVERSARIAL_CWDS[Math.floor(random() * ADVERSARIAL_CWDS.length)];
                const updatedAt = timestamps[Math.floor(random() * timestamps.length)];
                const status = statuses[Math.floor(random() * statuses.length)];
                const base: QaapAgentConversationSummaryDTO = summary(`adv-${index}`, cwd, updatedAt, status);
                generated.push(
                    cwd.startsWith('/tmp/qaap-worktrees/')
                        ? { ...base, parallelBaseCwd: '/home/qaap/repos/users/alice/acme/api' }
                        : base,
                );
            }
            const store = seedStoreFromSummaries(generated);
            const ctx = storeContext(store);
            const allSummaries = store.listAllSummaries();
            for (const project of ADVERSARIAL_PROJECTS) {
                const actual = findConversationsForProjectExtracted(ctx, project);
                const expected = referenceFind(allSummaries, project);
                expect(actual, `seed ${seed}, project ${project.name} (${project.github?.name ?? 'local'})`).to.deep.equal(expected);
            }
        }
    });

    it('stays exact through upserts, cwd moves, deletions, worktrees and timestamp ties', () => {
        const store = new QaapThreadStore();
        const ctx = storeContext(store);
        const assertAllEquivalent = (step: string): void => {
            const all = store.listAllSummaries();
            for (const project of ADVERSARIAL_PROJECTS) {
                expect(
                    findConversationsForProjectExtracted(ctx, project),
                    `${step}, project ${project.name}`,
                ).to.deep.equal(referenceFind(all, project));
            }
        };

        // Initial ties and mixed Windows/POSIX/worktree cwds.
        store.applySummarySnapshot([
            {
                cwd: '/home/qaap/repos/acme/api',
                conversations: [
                    summary('tie-1', '/home/qaap/repos/acme/api', 5000, 'idle'),
                    summary('tie-2', '/home/qaap/repos/acme/api', 5000, 'idle'),
                    summary('live-1', '/home/qaap/repos/acme/api', 1000, 'streaming'),
                ],
            },
            {
                cwd: 'C:\\Repo\\API\\',
                conversations: [
                    summary('win-1', 'C:\\Repo\\API\\', 5000, 'idle'),
                ],
            },
            {
                cwd: '/tmp/qaap-worktrees/wt-0',
                conversations: [{
                    ...summary('wt-1', '/tmp/qaap-worktrees/wt-0', 9000, 'streaming'),
                    parallelBaseCwd: '/home/qaap/repos/acme/api',
                }],
            },
        ]);
        assertAllEquivalent('initial snapshot');

        // Upsert new conversation with matching github.name differing from display name.
        store.upsertSummary(summary('sub-1', '/home/qaap/repos/acme/sub/api/', 6000));
        assertAllEquivalent('after upsert sub/api');

        // Move a conversation to another project's cwd via upsertSummary.
        store.upsertSummary(summary('tie-1', '/home/qaap/repos/acme/web', 7000, 'streaming'));
        assertAllEquivalent('after move tie-1 to web');

        // Move a worktree conversation into a Windows path of Mixed-Case.
        store.upsertSummary(summary('wt-1', 'C:\\Users\\alice\\Mixed-Case\\', 9500, 'idle'));
        assertAllEquivalent('after move wt-1 to Mixed-Case');

        // Remove conversations.
        store.removeSummary('win-1', 'C:\\Repo\\API\\');
        assertAllEquivalent('after remove win-1');

        store.removeSummary('live-1', '/home/qaap/repos/acme/api');
        assertAllEquivalent('after remove live-1');

        // Mutating the returned array must not corrupt the cached index.
        const firstRead = findConversationsForProjectExtracted(ctx, PROJECTS[0]);
        const expectedIds = firstRead.map(entry => entry.id);
        firstRead.reverse().splice(0);
        expect(findConversationsForProjectExtracted(ctx, PROJECTS[0]).map(entry => entry.id)).to.deep.equal(expectedIds);
    });

    it('falls back cleanly when a mocked threadStore omits listSummariesByCwdBasename', () => {
        const summaries = [
            summary('a1', '/home/qaap/repos/acme/api', 2000),
            summary('w1', '/home/qaap/repos/acme/web', 3000),
        ];
        const ctx = contextOf(summaries);
        expect(findConversationsForProjectExtracted(ctx, PROJECTS[0]).map(entry => entry.id)).to.deep.equal(['a1']);
        expect(findConversationsForProjectExtracted(ctx, PROJECTS[3]).map(entry => entry.id)).to.deep.equal(['w1']);
    });

    it('scales as O(conversations + projects) instead of O(projects * conversations) across busy, empty and worktree projects', () => {
        const activeCount = 50;
        const emptyCount = 250;
        const convsPerProject = 10;
        const worktreeCount = 500;
        const totalConversations = activeCount * convsPerProject + worktreeCount;
        let cwdReads = 0;

        const projects: LookupProject[] = [];
        const groups: Array<{ cwd: string; conversations: QaapAgentConversationSummaryDTO[] }> = [];
        for (let i = 0; i < activeCount; i++) {
            const name = `project-${i}`;
            const cwd = `/home/qaap/repos/users/alice/acme/${name}`;
            projects.push({ name, github: { owner: 'acme', name } });
            const conversations: QaapAgentConversationSummaryDTO[] = [];
            for (let k = 0; k < convsPerProject; k++) {
                const entry = summary(`p-${i}-${k}`, cwd, 1000 + i * 100 + k, k === 0 ? 'streaming' : 'idle');
                Object.defineProperty(entry, 'cwd', { get: () => { cwdReads++; return cwd; }, enumerable: true });
                conversations.push(entry);
            }
            groups.push({ cwd, conversations });
        }
        for (let i = 0; i < emptyCount; i++) {
            const name = `empty-${i}`;
            projects.push({ name, github: { owner: 'acme', name } });
        }
        for (let i = 0; i < worktreeCount; i++) {
            const cwd = `/tmp/qaap-worktrees/wt-${i}`;
            const entry: QaapAgentConversationSummaryDTO = {
                ...summary(`wt-${i}`, cwd, 500 + i),
                parallelBaseCwd: groups[i % activeCount].cwd,
            };
            Object.defineProperty(entry, 'cwd', { get: () => { cwdReads++; return cwd; }, enumerable: true });
            groups.push({ cwd, conversations: [entry] });
        }

        const store = new QaapThreadStore();
        store.applySummarySnapshot(groups);
        const ctx = storeContext(store);

        let totalMatched = 0;
        for (const project of projects) {
            totalMatched += findConversationsForProjectExtracted(ctx, project).length;
        }
        expect(totalMatched).to.equal(activeCount * convsPerProject);
        // Without the basename index this would be projects.length * totalConversations = 300 * 1000 = 300,000 reads.
        // With the lazy index each summary's cwd is read exactly once to populate the index.
        expect(cwdReads).to.equal(totalConversations);

        // A second pass across all 300 projects without a store mutation reads zero additional cwds.
        for (const project of projects) {
            findConversationsForProjectExtracted(ctx, project);
        }
        expect(cwdReads).to.equal(totalConversations);
    });
});
