// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyCiUnitTests, DEFAULT_REQUIRED_JOBS } from './qaap-verify-ci-unit-tests.mjs';

const REPO = 'juancristobalgd1/qaap';
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

function makeJob(name, {
    status = 'completed',
    conclusion = 'success',
    testConclusion = 'success',
    redundantConclusion = 'skipped',
    includeTestStep = true,
} = {}) {
    const steps = [];
    if (redundantConclusion !== undefined) {
        steps.push({ name: 'Redundant run', status: 'completed', conclusion: redundantConclusion });
    }
    if (includeTestStep) {
        steps.push({ name: 'Test (headless)', status: 'completed', conclusion: testConclusion });
    }
    return { name, status, conclusion, steps };
}

function makeMockFetch({ runs, jobsByRunId }) {
    return async url => {
        if (url.includes('/actions/workflows/')) {
            return {
                ok: true,
                status: 200,
                json: async () => ({ workflow_runs: runs }),
            };
        }
        const match = /\/actions\/runs\/(\d+)\/jobs/.exec(url);
        if (match) {
            const runId = Number(match[1]);
            return {
                ok: true,
                status: 200,
                json: async () => ({ jobs: jobsByRunId[runId] || [] }),
            };
        }
        return { ok: false, status: 404, text: async () => 'not found' };
    };
}

test('passes when push CI/CD run has real success on Linux Node 22 and 24 for exact SHA', async () => {
    const fetchImpl = makeMockFetch({
        runs: [{
            id: 101,
            run_number: 50,
            head_sha: SHA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            repository: { full_name: REPO },
            head_repository: { full_name: REPO },
        }],
        jobsByRunId: {
            101: [
                makeJob(DEFAULT_REQUIRED_JOBS[0]),
                makeJob(DEFAULT_REQUIRED_JOBS[1]),
            ],
        },
    });
    const res = await verifyCiUnitTests({
        repo: REPO,
        sha: SHA,
        fetchImpl,
        log: () => {},
    });
    assert.equal(res.runId, 101);
    assert.equal(res.event, 'push');
});

test('passes when workflow_dispatch CI/CD run succeeds after polling in_progress -> completed', async () => {
    let calls = 0;
    let clock = 0;
    const fetchImpl = async url => {
        if (url.includes('/actions/workflows/')) {
            calls += 1;
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    workflow_runs: [{
                        id: 202,
                        run_number: 51,
                        head_sha: SHA,
                        event: 'workflow_dispatch',
                        status: calls < 2 ? 'in_progress' : 'completed',
                        conclusion: calls < 2 ? null : 'success',
                        repository: { full_name: REPO },
                    }],
                }),
            };
        }
        return {
            ok: true,
            status: 200,
            json: async () => ({
                jobs: calls < 2
                    ? [
                        makeJob(DEFAULT_REQUIRED_JOBS[0]),
                        { name: DEFAULT_REQUIRED_JOBS[1], status: 'in_progress', conclusion: null, steps: [] },
                    ]
                    : [
                        makeJob(DEFAULT_REQUIRED_JOBS[0]),
                        makeJob(DEFAULT_REQUIRED_JOBS[1]),
                    ],
            }),
        };
    };
    const res = await verifyCiUnitTests({
        repo: REPO,
        sha: SHA,
        fetchImpl,
        sleepImpl: async ms => { clock += ms; },
        nowImpl: () => clock,
        pollIntervalMs: 10,
        timeoutMs: 1000,
        log: () => {},
    });
    assert.equal(res.runId, 202);
    assert.equal(calls, 2);
});

test('rejects pull_request runs even when both Linux jobs succeeded (PR runs only test affected packages)', async () => {
    let clock = 0;
    const fetchImpl = makeMockFetch({
        runs: [{
            id: 301,
            run_number: 60,
            head_sha: SHA,
            event: 'pull_request',
            status: 'completed',
            conclusion: 'success',
            repository: { full_name: REPO },
        }],
        jobsByRunId: {
            301: [
                makeJob(DEFAULT_REQUIRED_JOBS[0]),
                makeJob(DEFAULT_REQUIRED_JOBS[1]),
            ],
        },
    });
    await assert.rejects(
        () => verifyCiUnitTests({
            repo: REPO,
            sha: SHA,
            fetchImpl,
            sleepImpl: async ms => { clock += ms; },
            nowImpl: () => clock,
            initialGraceMs: 10,
            pollIntervalMs: 5,
            timeoutMs: 50,
            log: () => {},
        }),
        /No ci-cd\.yml workflow run with allowed event/
    );
});

test('rejects runs from a foreign repository or mismatched SHA', async () => {
    let clock = 0;
    const fetchImpl = makeMockFetch({
        runs: [
            {
                id: 401,
                run_number: 70,
                head_sha: OTHER_SHA,
                event: 'push',
                status: 'completed',
                conclusion: 'success',
                repository: { full_name: REPO },
            },
            {
                id: 402,
                run_number: 71,
                head_sha: SHA,
                event: 'push',
                status: 'completed',
                conclusion: 'success',
                repository: { full_name: 'evil-fork/qaap' },
            },
        ],
        jobsByRunId: {
            401: [makeJob(DEFAULT_REQUIRED_JOBS[0]), makeJob(DEFAULT_REQUIRED_JOBS[1])],
            402: [makeJob(DEFAULT_REQUIRED_JOBS[0]), makeJob(DEFAULT_REQUIRED_JOBS[1])],
        },
    });
    await assert.rejects(
        () => verifyCiUnitTests({
            repo: REPO,
            sha: SHA,
            fetchImpl,
            sleepImpl: async ms => { clock += ms; },
            nowImpl: () => clock,
            initialGraceMs: 10,
            pollIntervalMs: 5,
            timeoutMs: 50,
            log: () => {},
        }),
        /No ci-cd\.yml workflow run with allowed event/
    );
});

test('rejects skipped job or failure conclusion', async () => {
    const fetchImpl = makeMockFetch({
        runs: [{
            id: 501,
            run_number: 80,
            head_sha: SHA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            repository: { full_name: REPO },
        }],
        jobsByRunId: {
            501: [
                makeJob(DEFAULT_REQUIRED_JOBS[0]),
                makeJob(DEFAULT_REQUIRED_JOBS[1], { conclusion: 'skipped' }),
            ],
        },
    });
    await assert.rejects(
        () => verifyCiUnitTests({ repo: REPO, sha: SHA, fetchImpl, log: () => {} }),
        /ended with conclusion=skipped/
    );
});

test('rejects job where Test (headless) step was skipped or Redundant run succeeded', async () => {
    const fetchImpl = makeMockFetch({
        runs: [{
            id: 601,
            run_number: 90,
            head_sha: SHA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            repository: { full_name: REPO },
        }],
        jobsByRunId: {
            601: [
                makeJob(DEFAULT_REQUIRED_JOBS[0], { testConclusion: 'skipped', redundantConclusion: 'success' }),
                makeJob(DEFAULT_REQUIRED_JOBS[1]),
            ],
        },
    });
    await assert.rejects(
        () => verifyCiUnitTests({ repo: REPO, sha: SHA, fetchImpl, log: () => {} }),
        /Redundant run/
    );
});

test('rejects when one of the required Linux Node jobs is missing', async () => {
    const fetchImpl = makeMockFetch({
        runs: [{
            id: 701,
            run_number: 95,
            head_sha: SHA,
            event: 'push',
            status: 'completed',
            conclusion: 'success',
            repository: { full_name: REPO },
        }],
        jobsByRunId: {
            701: [makeJob(DEFAULT_REQUIRED_JOBS[0])],
        },
    });
    await assert.rejects(
        () => verifyCiUnitTests({ repo: REPO, sha: SHA, fetchImpl, log: () => {} }),
        /missing from completed run/
    );
});
