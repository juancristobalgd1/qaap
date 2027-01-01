// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO } from '../common/qaap-agent-conversation-client';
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
