// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapGithubOpenRepositoryResponse } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    QaapGithubWorkspaceJobError,
    QaapGithubWorkspaceJobRegistry,
    resolveQaapWorkspaceJobsMaxRunning,
    type QaapGithubWorkspaceJobContext,
} from './qaap-github-workspace-jobs';

const RESULT = {
    repository: { fullName: 'octocat/Hello-World' },
    workspaceUri: 'file:///workspace/repos/users/alice/octocat/Hello-World',
} as unknown as QaapGithubOpenRepositoryResponse;

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(err: unknown): void } {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

describe('QaapGithubWorkspaceJobRegistry', () => {

    const options = { ownerKey: 'alice', kind: 'clone' as const, label: 'octocat/Hello-World', dedupeKey: 'octocat/Hello-World' };

    it('reports progress and succeeds with the result', async () => {
        const registry = new QaapGithubWorkspaceJobRegistry();
        let context!: QaapGithubWorkspaceJobContext;
        const body = deferred<QaapGithubOpenRepositoryResponse>();
        const job = registry.start(options, ctx => { context = ctx; return body.promise; });
        expect(job.state).to.equal('running');
        expect(job.phase).to.equal('queued');
        await Promise.resolve();
        await Promise.resolve();

        context.report({ phase: 'cloning', percent: 40, detail: 'Receiving objects: 40%' });
        context.report({ phase: 'cloning', percent: 30 });
        let snapshot = registry.get('alice', job.id)!;
        expect(snapshot.phase).to.equal('cloning');
        expect(snapshot.percent).to.equal(40, 'percent never decreases');
        expect(snapshot.detail).to.equal('Receiving objects: 40%');

        body.resolve(RESULT);
        await registry.whenSettled(job.id);
        snapshot = registry.get('alice', job.id)!;
        expect(snapshot.state).to.equal('succeeded');
        expect(snapshot.phase).to.equal('ready');
        expect(snapshot.percent).to.equal(100);
        expect(snapshot.detail).to.equal(undefined);
        expect(snapshot.result).to.deep.equal(RESULT);
    });

    it('stores a described failure and the error code', async () => {
        const registry = new QaapGithubWorkspaceJobRegistry();
        const job = registry.start({ ...options, describeError: () => 'friendly message' }, async () => {
            throw new QaapGithubWorkspaceJobError('raw', 'plan_repo_limit');
        });
        await registry.whenSettled(job.id);
        const snapshot = registry.get('alice', job.id)!;
        expect(snapshot.state).to.equal('failed');
        expect(snapshot.error).to.equal('friendly message');
        expect(snapshot.errorCode).to.equal('plan_repo_limit');
        expect(snapshot.limit).to.equal(undefined);
        expect(snapshot.activeRepositories).to.equal(undefined);
    });

    it('carries the plan limit and the active repositories of a failed job', async () => {
        const registry = new QaapGithubWorkspaceJobRegistry();
        const job = registry.start(options, async () => {
            throw new QaapGithubWorkspaceJobError('Your plan allows 3 active repositories.', 'plan_limit', {
                limitReason: 'repo_limit',
                limit: 3,
                activeRepositories: ['qaap', 'vyyq'],
            });
        });
        await registry.whenSettled(job.id);
        const snapshot = registry.get('alice', job.id)!;
        expect(snapshot.errorCode).to.equal('plan_limit');
        expect(snapshot.limitReason).to.equal('repo_limit');
        expect(snapshot.limit).to.equal(3);
        expect(snapshot.activeRepositories).to.deep.equal(['qaap', 'vyyq']);
    });

    it('cancels through the abort signal and ignores later progress', async () => {
        const registry = new QaapGithubWorkspaceJobRegistry();
        let context!: QaapGithubWorkspaceJobContext;
        const job = registry.start(options, ctx => {
            context = ctx;
            return new Promise((_resolve, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('Git operation cancelled'))));
        });
        await Promise.resolve();
        const cancelled = await registry.cancel('alice', job.id);
        expect(cancelled?.state).to.equal('cancelled');
        expect(cancelled?.error).to.equal('Import cancelled.');
        context.report({ phase: 'cloning', percent: 90 });
        expect(registry.get('alice', job.id)?.percent).to.equal(undefined);
    });

    it('joins a running import of the same repository (case-insensitive) instead of cloning twice', () => {
        const registry = new QaapGithubWorkspaceJobRegistry();
        let starts = 0;
        const body = (): Promise<QaapGithubOpenRepositoryResponse> => { starts++; return new Promise(() => undefined); };
        const first = registry.start(options, body);
        const second = registry.start({ ...options, dedupeKey: 'OCTOCAT/hello-world' }, body);
        expect(second.id).to.equal(first.id);
        expect(registry.list('alice')).to.have.length(1);
        return Promise.resolve().then(() => expect(starts).to.equal(1));
    });

    it('isolates jobs by owner and hides anonymous jobs from listings', () => {
        const registry = new QaapGithubWorkspaceJobRegistry();
        const never = (): Promise<QaapGithubOpenRepositoryResponse> => new Promise(() => undefined);
        const owned = registry.start(options, never);
        const anonymous = registry.start({ ...options, ownerKey: undefined }, never);
        expect(registry.get('mallory', owned.id)).to.equal(undefined);
        expect(registry.get(undefined, owned.id)).to.equal(undefined);
        expect(registry.list('mallory')).to.deep.equal([]);
        expect(registry.list(undefined)).to.deep.equal([]);
        expect(registry.get(undefined, anonymous.id)?.id).to.equal(anonymous.id);
        expect(registry.get('alice', anonymous.id)).to.equal(undefined);
    });

    it('applies the dedupe and the per-owner bound to jobs without an owner too', () => {
        const registry = new QaapGithubWorkspaceJobRegistry();
        const never = (): Promise<QaapGithubOpenRepositoryResponse> => new Promise(() => undefined);
        const anonymous = { ...options, ownerKey: undefined };
        const first = registry.start(anonymous, never);
        expect(registry.start(anonymous, never).id).to.equal(first.id, 'the same repository joins the running import');
        for (let i = 1; i < 4; i++) {
            registry.start({ ...anonymous, dedupeKey: `o/r${i}` }, never);
        }
        expect(() => registry.start({ ...anonymous, dedupeKey: 'o/r4' }, never))
            .to.throw(QaapGithubWorkspaceJobError).with.property('code', 'too_many_imports');
        expect(() => registry.start(options, never), 'a signed-in owner keeps their own bound').not.to.throw();
    });

    it('refuses a new import once the backend runs its global bound, whoever started them', () => {
        const registry = new QaapGithubWorkspaceJobRegistry();
        Object.assign(registry, { maxRunningJobs: 3 });
        const never = (): Promise<QaapGithubOpenRepositoryResponse> => new Promise(() => undefined);
        registry.start({ ...options, ownerKey: 'alice', dedupeKey: 'o/a' }, never);
        registry.start({ ...options, ownerKey: 'bob', dedupeKey: 'o/b' }, never);
        registry.start({ ...options, ownerKey: 'carol', dedupeKey: 'o/c' }, never);
        expect(() => registry.start({ ...options, ownerKey: 'dave', dedupeKey: 'o/d' }, never))
            .to.throw(QaapGithubWorkspaceJobError).with.property('code', 'server_busy');
        expect(registry.start({ ...options, ownerKey: 'alice', dedupeKey: 'o/a' }, never).state,
            'joining a running import is not a new one').to.equal('running');
    });

    it('frees a global slot when an import finishes', async () => {
        const registry = new QaapGithubWorkspaceJobRegistry();
        Object.assign(registry, { maxRunningJobs: 1 });
        const body = deferred<QaapGithubOpenRepositoryResponse>();
        const job = registry.start(options, () => body.promise);
        expect(() => registry.start({ ...options, ownerKey: 'bob' }, () => new Promise(() => undefined)))
            .to.throw(QaapGithubWorkspaceJobError);
        body.resolve(RESULT);
        await registry.whenSettled(job.id);
        expect(registry.start({ ...options, ownerKey: 'bob' }, () => new Promise(() => undefined)).state).to.equal('running');
    });

    it('reads the global bound from QAAP_WORKSPACE_JOBS_MAX_RUNNING with a safe default', () => {
        expect(resolveQaapWorkspaceJobsMaxRunning({})).to.equal(8);
        expect(resolveQaapWorkspaceJobsMaxRunning({ QAAP_WORKSPACE_JOBS_MAX_RUNNING: '3' })).to.equal(3);
        expect(resolveQaapWorkspaceJobsMaxRunning({ QAAP_WORKSPACE_JOBS_MAX_RUNNING: '0' })).to.equal(8);
        expect(resolveQaapWorkspaceJobsMaxRunning({ QAAP_WORKSPACE_JOBS_MAX_RUNNING: 'lots' })).to.equal(8);
    });

    it('limits concurrent imports per owner', () => {
        const registry = new QaapGithubWorkspaceJobRegistry();
        const never = (): Promise<QaapGithubOpenRepositoryResponse> => new Promise(() => undefined);
        for (let i = 0; i < 4; i++) {
            registry.start({ ...options, dedupeKey: `o/r${i}` }, never);
        }
        expect(() => registry.start({ ...options, dedupeKey: 'o/r4' }, never)).to.throw(QaapGithubWorkspaceJobError);
    });

    it('prunes finished jobs after the retention window', async () => {
        let now = 1_000_000;
        const registry = new (class extends QaapGithubWorkspaceJobRegistry {
            protected override now(): number {
                return now;
            }
        })();
        const job = registry.start(options, async () => RESULT);
        await registry.whenSettled(job.id);
        expect(registry.list('alice')).to.have.length(1);
        now += 16 * 60_000;
        expect(registry.list('alice')).to.deep.equal([]);
    });
});
