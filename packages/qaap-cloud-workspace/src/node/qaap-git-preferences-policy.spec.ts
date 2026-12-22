// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { safeUserIdSegment } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import {
    QAAP_ANONYMOUS_WORKTREE_SEGMENT,
    effectiveQaapWorktreeMaxAgeMs,
    resolveQaapWorktreeGcDays,
    worktreeRetentionBySegment,
} from './qaap-git-preferences-policy';
import { QaapGitCommitIdentity, qaapGitCommitIdentityArgs, resolveQaapGitCommitIdentity } from './qaap-git-commit-identity';

const DAY = 24 * 60 * 60 * 1000;

describe('Git preferences worktree policy', () => {

    describe('resolveQaapWorktreeGcDays', () => {

        it('is 7 days when unset, the value when set, and off for 0 or an invalid value', () => {
            expect(resolveQaapWorktreeGcDays({} as NodeJS.ProcessEnv)).to.equal(7);
            expect(resolveQaapWorktreeGcDays({ QAAP_WORKTREE_GC_DAYS: '14' } as NodeJS.ProcessEnv)).to.equal(14);
            expect(resolveQaapWorktreeGcDays({ QAAP_WORKTREE_GC_DAYS: '0' } as NodeJS.ProcessEnv)).to.equal(0);
            expect(resolveQaapWorktreeGcDays({ QAAP_WORKTREE_GC_DAYS: '-3' } as NodeJS.ProcessEnv)).to.equal(0);
            expect(resolveQaapWorktreeGcDays({ QAAP_WORKTREE_GC_DAYS: 'soon' } as NodeJS.ProcessEnv)).to.equal(0);
        });
    });

    describe('effectiveQaapWorktreeMaxAgeMs', () => {

        it('keeps the server age when the user made no choice', () => {
            expect(effectiveQaapWorktreeMaxAgeMs(7, undefined)).to.equal(7 * DAY);
        });

        it('never collects when the user chose never', () => {
            expect(effectiveQaapWorktreeMaxAgeMs(7, 0)).to.equal(Number.POSITIVE_INFINITY);
        });

        it('only keeps worktrees longer: the longer of the server days and the user days', () => {
            expect(effectiveQaapWorktreeMaxAgeMs(7, 14)).to.equal(14 * DAY);
            expect(effectiveQaapWorktreeMaxAgeMs(7, 30)).to.equal(30 * DAY);
            expect(effectiveQaapWorktreeMaxAgeMs(14, 7)).to.equal(14 * DAY);
            expect(effectiveQaapWorktreeMaxAgeMs(7, 7)).to.equal(7 * DAY);
        });
    });

    describe('worktreeRetentionBySegment', () => {

        it('maps a login to its worktree directory segment and an owner-less user to the anonymous segment', () => {
            const bySegment = worktreeRetentionBySegment([
                { login: 'ada', days: 30 },
                { login: undefined, days: 0 },
            ]);
            expect(bySegment.get(safeUserIdSegment('ada'))).to.equal(30);
            expect(bySegment.get(QAAP_ANONYMOUS_WORKTREE_SEGMENT)).to.equal(0);
            expect(bySegment.size).to.equal(2);
        });

        it('keeps the longest retention when several entries share a segment, and never beats any number of days', () => {
            const segment = safeUserIdSegment('ada');
            expect(worktreeRetentionBySegment([
                { login: 'ada', days: 7 },
                { login: 'ada', days: 30 },
            ]).get(segment)).to.equal(30);
            expect(worktreeRetentionBySegment([
                { login: 'ada', days: 30 },
                { login: 'ada', days: 0 },
            ]).get(segment)).to.equal(0);
        });
    });
});

describe('Git commit identity', () => {

    const fallback: QaapGitCommitIdentity = { name: 'qaap', email: 'qaap@local' };

    it('gives the commit its author and committer through execFile arguments', () => {
        expect(qaapGitCommitIdentityArgs({ name: 'Ada Lovelace', email: 'ada@example.com' })).to.deep.equal([
            '-c', 'user.name=Ada Lovelace', '-c', 'user.email=ada@example.com',
        ]);
    });

    it('uses the user identity only when both of its fields are set', () => {
        expect(resolveQaapGitCommitIdentity({ commitAuthorName: 'Ada', commitAuthorEmail: 'ada@example.com' }, fallback))
            .to.deep.equal({ name: 'Ada', email: 'ada@example.com' });
        expect(resolveQaapGitCommitIdentity({ commitAuthorName: 'Ada' }, fallback)).to.equal(fallback);
        expect(resolveQaapGitCommitIdentity({}, fallback)).to.equal(fallback);
        expect(resolveQaapGitCommitIdentity(undefined, fallback)).to.equal(fallback);
    });
});
