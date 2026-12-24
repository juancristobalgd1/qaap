// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { nls } from '@theia/core/lib/common/nls';
import {
    applyQaapGitPreferencesPatch,
    isQaapGitDraftPullRequest,
    parseQaapGitPreferencesUpdate,
    qaapWorktreeRetentionChoices,
    sanitizeQaapGitPreferences,
} from './qaap-git-preferences';

describe('Git preferences contract', () => {

    describe('parseQaapGitPreferencesUpdate', () => {

        const errorOf = (body: unknown): string | undefined => {
            const result = parseQaapGitPreferencesUpdate(body);
            return result.ok ? undefined : result.error;
        };

        it('localizes every validation message through nls.localize', () => {
            const keys: string[] = [];
            const localize = nls.localize;
            (nls as unknown as { localize: typeof nls.localize }).localize = (key, defaultValue, ...args) => {
                keys.push(key);
                return localize(key, defaultValue, ...args);
            };
            try {
                errorOf([]);
                errorOf({ unknownField: 1 });
                errorOf({ pullRequestMode: 'x' });
                errorOf({ commitAuthorName: 'Ada' });
                errorOf({ commitAuthorName: 'Ada', commitAuthorEmail: 'not-an-email' });
                errorOf({ commitAuthorName: '<Ada>', commitAuthorEmail: 'ada@example.com' });
            } finally {
                (nls as unknown as { localize: typeof nls.localize }).localize = localize;
            }
            expect(keys).to.have.length(6);
            expect(keys.every(key => key.startsWith('theia/qaap/gitPreferences/'))).to.equal(true);
        });

        it('accepts an empty patch and every valid field', () => {
            expect(parseQaapGitPreferencesUpdate({})).to.deep.equal({ ok: true, patch: {} });
            expect(parseQaapGitPreferencesUpdate({
                pullRequestMode: 'draft',
                autofixByDefault: false,
                commitAuthorName: '  Ada Lovelace ',
                commitAuthorEmail: 'ada@example.com',
                worktreeRetentionDays: 30,
            })).to.deep.equal({
                ok: true,
                patch: {
                    pullRequestMode: 'draft',
                    autofixByDefault: false,
                    commitAuthorName: 'Ada Lovelace',
                    commitAuthorEmail: 'ada@example.com',
                    worktreeRetentionDays: 30,
                },
            });
        });

        it('keeps null as "clear this field"', () => {
            expect(parseQaapGitPreferencesUpdate({ pullRequestMode: null, worktreeRetentionDays: null })).to.deep.equal({
                ok: true,
                patch: { pullRequestMode: null, worktreeRetentionDays: null },
            });
        });

        it('refuses a body that is not an object and unknown fields', () => {
            expect(errorOf(undefined)).to.equal('The body must be a JSON object.');
            expect(errorOf('draft')).to.equal('The body must be a JSON object.');
            expect(errorOf([])).to.equal('The body must be a JSON object.');
            expect(errorOf({ unknownField: true })).to.equal('Unknown Git preference.');
        });

        it('validates the pull request mode, the autofix default and the retention', () => {
            expect(errorOf({ pullRequestMode: 'ready' })).to.contain('pullRequestMode');
            expect(errorOf({ autofixByDefault: 'yes' })).to.contain('autofixByDefault');
            for (const attempts of [0, 11, 2.5, '3']) {
                expect(errorOf({ autofixMaxAttempts: attempts }), String(attempts)).to.contain('1 to 10');
            }
            expect(errorOf({ autofixMaxAttempts: 5 })).to.equal(undefined);
            expect(errorOf({ autofixMaxAttempts: null })).to.equal(undefined);
            expect(errorOf({ worktreeRetentionDays: 5 })).to.contain('worktreeRetentionDays');
            expect(errorOf({ worktreeRetentionDays: '7' })).to.contain('worktreeRetentionDays');
            expect(errorOf({ worktreeRetentionDays: 0 })).to.equal(undefined);
            expect(errorOf({ autofixByDefault: true })).to.equal(undefined);
        });

        it('requires the author name and email together', () => {
            const pair = 'Enter both an author name and an email, or clear both.';
            expect(errorOf({ commitAuthorName: 'Ada' })).to.equal(pair);
            expect(errorOf({ commitAuthorEmail: 'ada@example.com' })).to.equal(pair);
            expect(errorOf({ commitAuthorName: 'Ada', commitAuthorEmail: null })).to.equal(pair);
            expect(errorOf({ commitAuthorName: null, commitAuthorEmail: 'ada@example.com' })).to.equal(pair);
            expect(errorOf({ commitAuthorName: null, commitAuthorEmail: null })).to.equal(undefined);
        });

        it('limits the author name to 1-100 characters without control characters, < or >', () => {
            const email = 'ada@example.com';
            expect(errorOf({ commitAuthorName: '   ', commitAuthorEmail: email })).to.contain('author name must be 1 to 100');
            expect(errorOf({ commitAuthorName: 'a'.repeat(101), commitAuthorEmail: email })).to.contain('author name must be 1 to 100');
            expect(errorOf({ commitAuthorName: 'a'.repeat(100), commitAuthorEmail: email })).to.equal(undefined);
            expect(errorOf({ commitAuthorName: 'Ada\nLovelace', commitAuthorEmail: email })).to.contain('cannot contain');
            expect(errorOf({ commitAuthorName: 'Ada\tL', commitAuthorEmail: email })).to.contain('cannot contain');
            expect(errorOf({ commitAuthorName: 'Ada <x>', commitAuthorEmail: email })).to.contain('cannot contain');
            expect(errorOf({ commitAuthorName: 'Ada', commitAuthorEmail: 42 })).to.contain('Enter both');
            expect(errorOf({ commitAuthorName: 42, commitAuthorEmail: 'ada@example.com' })).to.contain('Enter both');
            expect(errorOf({ commitAuthorName: 42, commitAuthorEmail: null })).to.contain('Enter both');
        });

        it('checks the author email: plausible, at most 254 characters, no spaces or brackets', () => {
            const name = 'Ada';
            expect(errorOf({ commitAuthorName: name, commitAuthorEmail: 'not-an-email' })).to.contain('valid author email');
            expect(errorOf({ commitAuthorName: name, commitAuthorEmail: 'ada @example.com' })).to.contain('valid author email');
            expect(errorOf({ commitAuthorName: name, commitAuthorEmail: 'a<b>@example.com' })).to.contain('valid author email');
            expect(errorOf({ commitAuthorName: name, commitAuthorEmail: `${'a'.repeat(250)}@x.io` })).to.contain('valid author email');
            expect(errorOf({ commitAuthorName: name, commitAuthorEmail: 'ada@example.com\n' })).to.equal(undefined);
        });
    });

    describe('applyQaapGitPreferencesPatch', () => {

        it('sets present values, removes null ones and keeps absent ones', () => {
            const current = { pullRequestMode: 'draft' as const, autofixByDefault: false, worktreeRetentionDays: 14 as const };
            expect(applyQaapGitPreferencesPatch(current, { autofixByDefault: true, worktreeRetentionDays: null })).to.deep.equal({
                pullRequestMode: 'draft',
                autofixByDefault: true,
            });
        });
    });

    describe('sanitizeQaapGitPreferences', () => {

        it('reads a stored record back and treats anything invalid as unset', () => {
            expect(sanitizeQaapGitPreferences(undefined)).to.deep.equal({});
            expect(sanitizeQaapGitPreferences('garbage')).to.deep.equal({});
            expect(sanitizeQaapGitPreferences({ pullRequestMode: 'draft', worktreeRetentionDays: 9 })).to.deep.equal({});
            expect(sanitizeQaapGitPreferences({ pullRequestMode: 'draft', worktreeRetentionDays: 14 })).to.deep.equal({
                pullRequestMode: 'draft',
                worktreeRetentionDays: 14,
            });
        });
    });

    describe('isQaapGitDraftPullRequest', () => {

        it('a red verdict is always a draft; draft mode makes every pull request a draft; unset keeps today', () => {
            expect(isQaapGitDraftPullRequest(true, undefined)).to.equal(true);
            expect(isQaapGitDraftPullRequest(true, 'auto')).to.equal(true);
            expect(isQaapGitDraftPullRequest(false, undefined)).to.equal(false);
            expect(isQaapGitDraftPullRequest(false, 'auto')).to.equal(false);
            expect(isQaapGitDraftPullRequest(false, 'draft')).to.equal(true);
            expect(isQaapGitDraftPullRequest(true, 'draft')).to.equal(true);
        });
    });

    describe('qaapWorktreeRetentionChoices', () => {

        it('offers 7, 14, 30 and never by default', () => {
            expect(qaapWorktreeRetentionChoices(7)).to.deep.equal([7, 14, 30, 0]);
        });

        it('never offers a retention shorter than the server value, but keeps the server value itself', () => {
            expect(qaapWorktreeRetentionChoices(14)).to.deep.equal([14, 30, 0]);
            expect(qaapWorktreeRetentionChoices(10)).to.deep.equal([10, 14, 30, 0]);
            expect(qaapWorktreeRetentionChoices(45)).to.deep.equal([45, 0]);
        });

        it('treats a disabled GC as the default options', () => {
            expect(qaapWorktreeRetentionChoices(0)).to.deep.equal([7, 14, 30, 0]);
        });
    });
});
