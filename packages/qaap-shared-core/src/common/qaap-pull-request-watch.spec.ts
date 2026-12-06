// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    createPullRequestAutofixState,
    diffPullRequestWatch,
    mergePullRequestWatchPendingEvents,
    parseAgentWatchPullRequestSignal,
    parsePullRequestWatchTarget,
    pullRequestWatchUrl,
    QAAP_AGENT_WATCH_PR_MARKER,
    QAAP_PR_WATCH_MAX_COMMENT_IDS,
    QAAP_PR_WATCH_MAX_PENDING_EVENTS,
    QAAP_PR_WATCH_MAX_REVIEW_IDS,
    summarizePullRequestWatch,
    summarizePullRequestWatchChecks,
    type QaapPullRequestWatch,
    type QaapPullRequestWatchSnapshot,
} from './qaap-pull-request-watch';

function emptySnapshot(overrides: Partial<QaapPullRequestWatchSnapshot> = {}): QaapPullRequestWatchSnapshot {
    return {
        prState: 'open',
        headSha: 'sha-1',
        checks: [],
        reviews: [],
        comments: [],
        ...overrides,
    };
}

describe('qaap-pull-request-watch', () => {

    describe('parsePullRequestWatchTarget & parseAgentWatchPullRequestSignal', () => {

        it('parses bare numbers, #numbers and GitHub PR URLs', () => {
            expect(parsePullRequestWatchTarget('42')).to.deep.equal({ number: 42 });
            expect(parsePullRequestWatchTarget('#42')).to.deep.equal({ number: 42 });
            expect(parsePullRequestWatchTarget('`#108`')).to.deep.equal({ number: 108 });
            expect(parsePullRequestWatchTarget('https://github.com/acme/demo/pull/544')).to.deep.equal({
                owner: 'acme',
                repo: 'demo',
                number: 544,
            });
            expect(parsePullRequestWatchTarget('<https://www.github.com/acme/demo.git/pull/7/files#diff-1>')).to.deep.equal({
                owner: 'acme',
                repo: 'demo',
                number: 7,
            });
        });

        it('rejects garbage, zero, negative numbers and non-PR URLs', () => {
            expect(parsePullRequestWatchTarget(undefined)).to.equal(undefined);
            expect(parsePullRequestWatchTarget('')).to.equal(undefined);
            expect(parsePullRequestWatchTarget('0')).to.equal(undefined);
            expect(parsePullRequestWatchTarget('-3')).to.equal(undefined);
            expect(parsePullRequestWatchTarget('not-a-pr')).to.equal(undefined);
            expect(parsePullRequestWatchTarget('https://github.com/acme/demo/issues/42')).to.equal(undefined);
            expect(parsePullRequestWatchTarget('https://example.com/acme/demo/pull/42')).to.equal(undefined);
        });

        it('extracts the last valid marker outside fenced code blocks', () => {
            const text = [
                'I opened the pull request.',
                '```md',
                `${QAAP_AGENT_WATCH_PR_MARKER} 999`,
                '```',
                `${QAAP_AGENT_WATCH_PR_MARKER} 12`,
                `${QAAP_AGENT_WATCH_PR_MARKER} not-valid`,
                `${QAAP_AGENT_WATCH_PR_MARKER} https://github.com/acme/demo/pull/55`,
            ].join('\n');
            expect(parseAgentWatchPullRequestSignal(text)).to.deep.equal({
                owner: 'acme',
                repo: 'demo',
                number: 55,
            });
        });

        it('ignores markers inside fenced code blocks when none appear outside', () => {
            const text = [
                'Use this syntax:',
                '```',
                `${QAAP_AGENT_WATCH_PR_MARKER} 42`,
                '```',
            ].join('\n');
            expect(parseAgentWatchPullRequestSignal(text)).to.equal(undefined);
        });
    });

    describe('summarizePullRequestWatchChecks', () => {

        it('classifies none, pending, failed and passed', () => {
            expect(summarizePullRequestWatchChecks([])).to.equal('none');
            expect(summarizePullRequestWatchChecks([
                { name: 'build', status: 'completed', conclusion: 'success' },
                { name: 'lint', status: 'in_progress' },
            ])).to.equal('pending');
            expect(summarizePullRequestWatchChecks([
                { name: 'build', status: 'completed', conclusion: 'success' },
                { name: 'test', status: 'completed', conclusion: 'failure' },
            ])).to.equal('failed');
            expect(summarizePullRequestWatchChecks([
                { name: 'build', status: 'completed', conclusion: 'success' },
                { name: 'optional', status: 'completed', conclusion: 'skipped' },
            ])).to.equal('passed');
        });
    });

    describe('diffPullRequestWatch', () => {

        it('records baseline without waking for pre-existing reviews/comments or passed checks', () => {
            const diff = diffPullRequestWatch(
                { lastSeen: { reviewIds: [], commentIds: [] }, lastPolledAt: undefined },
                emptySnapshot({
                    checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
                    reviews: [{ id: 10, author: 'bob', state: 'APPROVED', body: 'LGTM' }],
                    comments: [{ id: 20, author: 'bob', body: 'Nice' }, { id: 30, kind: 'review', author: 'bob', body: 'inline', path: 'a.ts' }],
                }),
            );
            expect(diff.events).to.deep.equal([]);
            expect(diff.terminal).to.equal(undefined);
            expect(diff.lastSeen).to.deep.equal({
                headSha: 'sha-1',
                checks: 'passed',
                reviewIds: [10],
                commentIds: [20],
                reviewCommentIds: [30],
                prState: 'open',
            });
        });

        it('reports checks already red at baseline as a typed event, marking which failures are actionable', () => {
            const diff = diffPullRequestWatch(
                { lastSeen: { reviewIds: [], commentIds: [] }, lastPolledAt: undefined },
                emptySnapshot({
                    checks: [
                        { name: 'test', status: 'completed', conclusion: 'failure', url: 'https://ci/t', id: 7, appSlug: 'github-actions' },
                        { name: 'deploy', status: 'completed', conclusion: 'cancelled' },
                        { name: 'lint', status: 'completed', conclusion: 'success' },
                    ],
                    reviews: [{ id: 10, author: 'bob', state: 'COMMENTED', body: 'old' }],
                }),
            );
            expect(diff.events).to.deep.equal([{
                kind: 'checks-failed',
                headSha: 'sha-1',
                checks: [
                    { name: 'test', conclusion: 'failure', url: 'https://ci/t', id: 7, appSlug: 'github-actions', actionable: true },
                    { name: 'deploy', conclusion: 'cancelled', actionable: false },
                ],
            }]);
            expect(diff.lastSeen.checksFailedReportedFor).to.equal('sha-1');
        });

        it('reports a red head once, even across a poll whose checks fetch failed (reads as none)', () => {
            const red = emptySnapshot({ checks: [{ name: 'test', status: 'completed', conclusion: 'failure' }] });
            const first = diffPullRequestWatch({ lastSeen: { headSha: 'sha-1', checks: 'pending', reviewIds: [], commentIds: [] }, lastPolledAt: 1 }, red);
            expect(first.events).to.have.length(1);
            const blank = diffPullRequestWatch({ lastSeen: first.lastSeen, lastPolledAt: 2 }, emptySnapshot());
            expect(blank.events).to.deep.equal([]);
            expect(blank.lastSeen.checksFailedReportedFor).to.equal('sha-1');
            const again = diffPullRequestWatch({ lastSeen: blank.lastSeen, lastPolledAt: 3 }, red);
            expect(again.events).to.deep.equal([]);
        });

        it('reports the same head again after a re-run (pending in between) fails again', () => {
            const red = emptySnapshot({ checks: [{ name: 'test', status: 'completed', conclusion: 'failure' }] });
            const first = diffPullRequestWatch({ lastSeen: { headSha: 'sha-1', checks: 'pending', reviewIds: [], commentIds: [] }, lastPolledAt: 1 }, red);
            const rerun = diffPullRequestWatch({ lastSeen: first.lastSeen, lastPolledAt: 2 },
                emptySnapshot({ checks: [{ name: 'test', status: 'in_progress' }] }));
            expect(rerun.lastSeen.checksFailedReportedFor).to.equal(undefined);
            const again = diffPullRequestWatch({ lastSeen: rerun.lastSeen, lastPolledAt: 3 }, red);
            expect(again.events.map(event => event.kind)).to.deep.equal(['checks-failed']);
        });

        it('does not re-report a head an older watch already saw red', () => {
            const diff = diffPullRequestWatch(
                { lastSeen: { headSha: 'sha-1', checks: 'failed', reviewIds: [], commentIds: [] }, lastPolledAt: 1 },
                emptySnapshot({ checks: [{ name: 'test', status: 'completed', conclusion: 'failure' }] }),
            );
            expect(diff.events).to.deep.equal([]);
        });

        it('reports all checks passed on a pending -> passed transition', () => {
            const passed = diffPullRequestWatch(
                { lastSeen: { headSha: 'sha-2', checks: 'pending', reviewIds: [], commentIds: [] }, lastPolledAt: 300 },
                emptySnapshot({ headSha: 'sha-2', checks: [{ name: 'test', status: 'completed', conclusion: 'success' }] }),
            );
            expect(passed.events).to.deep.equal([{ kind: 'checks-passed', headSha: 'sha-2' }]);
        });

        it('reports a merge conflict once per head and base pair, again after it was resolved', () => {
            const conflicted = emptySnapshot({ baseSha: 'base-1', mergeable: false });
            const first = diffPullRequestWatch({ lastSeen: { headSha: 'sha-1', reviewIds: [], commentIds: [] }, lastPolledAt: 1 }, conflicted);
            expect(first.events).to.deep.equal([{ kind: 'conflict', headSha: 'sha-1', baseSha: 'base-1' }]);
            const computing = diffPullRequestWatch({ lastSeen: first.lastSeen, lastPolledAt: 2 }, emptySnapshot({ baseSha: 'base-1' }));
            expect(computing.events).to.deep.equal([]);
            const still = diffPullRequestWatch({ lastSeen: computing.lastSeen, lastPolledAt: 3 }, conflicted);
            expect(still.events).to.deep.equal([]);
            const resolved = diffPullRequestWatch({ lastSeen: still.lastSeen, lastPolledAt: 4 }, emptySnapshot({ baseSha: 'base-1', mergeable: true }));
            const back = diffPullRequestWatch({ lastSeen: resolved.lastSeen, lastPolledAt: 5 }, conflicted);
            expect(back.events.map(event => event.kind)).to.deep.equal(['conflict']);
        });

        it('reports new reviews and comments with their author, skipping pending, dismissed and empty comment-only wrappers', () => {
            const diff = diffPullRequestWatch(
                { lastSeen: { headSha: 'sha-1', checks: 'passed', reviewIds: [1], commentIds: [10], reviewCommentIds: [] }, lastPolledAt: 100 },
                emptySnapshot({
                    checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
                    reviews: [
                        { id: 1, author: 'bob', state: 'COMMENTED', body: 'already seen' },
                        { id: 3, author: 'bob', state: 'COMMENTED', body: '   ' },
                        { id: 4, author: 'bob', state: 'PENDING', body: 'draft' },
                        { id: 6, author: 'bob', state: 'DISMISSED', body: 'gone' },
                        { id: 5, author: 'carol', authorAssociation: 'MEMBER', state: 'CHANGES_REQUESTED', body: 'please fix' },
                    ],
                    comments: [
                        { id: 10, kind: 'issue', author: 'bob', body: 'seen' },
                        { id: 12, kind: 'review', author: 'bob', authorType: 'User', body: 'Please rename this', path: 'src/a.ts', line: 42 },
                        { id: 13, kind: 'issue', author: 'dave', body: 'Top-level comment' },
                    ],
                }),
            );
            expect(diff.events).to.deep.equal([
                { kind: 'review', id: 5, state: 'changes_requested', body: 'please fix', author: 'carol', authorAssociation: 'MEMBER' },
                { kind: 'comment', id: 13, commentKind: 'issue', body: 'Top-level comment', author: 'dave' },
                { kind: 'comment', id: 12, commentKind: 'review', body: 'Please rename this', path: 'src/a.ts', line: 42, author: 'bob', authorType: 'User' },
            ]);
            expect(diff.lastSeen.commentIds).to.deep.equal([10, 13]);
            expect(diff.lastSeen.reviewCommentIds).to.deep.equal([12]);
        });

        it('keeps issue and review comment ids apart, so a low id of one kind is not hidden by the other', () => {
            const seenIssue = Array.from({ length: QAAP_PR_WATCH_MAX_COMMENT_IDS }, (_, i) => i + 5000);
            const diff = diffPullRequestWatch(
                { lastSeen: { headSha: 'sha-1', reviewIds: [], commentIds: seenIssue, reviewCommentIds: [] }, lastPolledAt: 1 },
                emptySnapshot({ comments: [{ id: 50, kind: 'review', author: 'bob', body: 'inline', path: 'a.ts' }] }),
            );
            expect(diff.events.map(event => event.kind === 'comment' ? event.id : 0)).to.deep.equal([50]);
        });

        it('treats review comments of a watch saved before they had their own list as already seen', () => {
            const diff = diffPullRequestWatch(
                { lastSeen: { headSha: 'sha-1', reviewIds: [], commentIds: [10, 11] }, lastPolledAt: 1 },
                emptySnapshot({ comments: [
                    { id: 10, kind: 'issue', author: 'bob', body: 'old' },
                    { id: 11, kind: 'review', author: 'bob', body: 'old inline', path: 'a.ts' },
                ] }),
            );
            expect(diff.events).to.deep.equal([]);
            expect(diff.lastSeen.reviewCommentIds).to.include(11);
        });

        it('caps remembered review ids and does not re-report old ids that fell off the cap', () => {
            const seenReviews = Array.from({ length: QAAP_PR_WATCH_MAX_REVIEW_IDS }, (_, i) => i + 100);
            const diff = diffPullRequestWatch(
                { lastSeen: { headSha: 'sha-1', checks: 'none', reviewIds: seenReviews, commentIds: [] }, lastPolledAt: 100 },
                emptySnapshot({
                    reviews: [
                        { id: 50, author: 'bob', state: 'APPROVED', body: 'old review below floor' },
                        { id: 999, author: 'bob', state: 'APPROVED', body: 'brand new' },
                    ],
                }),
            );
            expect(diff.events.map(event => event.kind === 'review' ? event.id : 0)).to.deep.equal([999]);
            expect(diff.lastSeen.reviewIds).to.have.length(QAAP_PR_WATCH_MAX_REVIEW_IDS);
        });

        it('returns terminal merged or closed with no wake events', () => {
            const merged = diffPullRequestWatch(
                { lastSeen: { reviewIds: [], commentIds: [] }, lastPolledAt: 100 },
                emptySnapshot({ prState: 'merged' }),
            );
            expect(merged.terminal).to.equal('merged');
            expect(merged.events).to.deep.equal([]);
            expect(merged.lastSeen.prState).to.equal('merged');

            const closed = diffPullRequestWatch(
                { lastSeen: { reviewIds: [], commentIds: [] }, lastPolledAt: 100 },
                emptySnapshot({ prState: 'closed' }),
            );
            expect(closed.terminal).to.equal('closed');
            expect(closed.events).to.deep.equal([]);
        });
    });

    describe('helpers', () => {

        it('dedupes pending events by identity and caps them', () => {
            const initial = Array.from({ length: QAAP_PR_WATCH_MAX_PENDING_EVENTS }, (_, i) => `ev-${i}`);
            const merged = mergePullRequestWatchPendingEvents(initial, ['ev-5', 'ev-new-1', 'ev-new-2']);
            expect(merged).to.have.length(QAAP_PR_WATCH_MAX_PENDING_EVENTS);
            expect(merged[0]).to.equal('ev-2');
            expect(merged.slice(-2)).to.deep.equal(['ev-new-1', 'ev-new-2']);
            const review = { kind: 'review' as const, id: 1, state: 'commented', body: 'a', author: 'bob' };
            expect(mergePullRequestWatchPendingEvents([review], [{ ...review, body: 'edited' }])).to.deep.equal([review]);
        });

        it('builds summary and URL, with the autofix part only in autofix mode', () => {
            const watch: QaapPullRequestWatch = {
                owner: 'acme',
                repo: 'demo',
                number: 42,
                startedAt: 1,
                startedBy: 'agent',
                state: 'watching',
                lastSeen: { reviewIds: [], commentIds: [] },
            };
            expect(pullRequestWatchUrl(watch)).to.equal('https://github.com/acme/demo/pull/42');
            expect(summarizePullRequestWatch(watch)).to.deep.equal({
                owner: 'acme',
                repo: 'demo',
                number: 42,
                state: 'watching',
                startedBy: 'agent',
            });
            const autofix: QaapPullRequestWatch = {
                ...watch,
                startedBy: 'task-pr',
                mode: 'autofix',
                autofix: { ...createPullRequestAutofixState(3), attempts: 2, ignoredUntrusted: 1 },
            };
            expect(summarizePullRequestWatch(autofix)?.autofix).to.deep.equal({ state: 'active', attempts: 2, maxAttempts: 3, ignoredUntrusted: 1 });
            expect(summarizePullRequestWatch(autofix)?.mode).to.equal('autofix');
        });
    });
});
