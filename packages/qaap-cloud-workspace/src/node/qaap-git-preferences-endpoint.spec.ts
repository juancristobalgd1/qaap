// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_GIT_PREFERENCES_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-git-preferences';
import { QaapGitPreferencesEndpoint } from './qaap-git-preferences-endpoint';
import { QaapGitPreferencesStore } from './qaap-git-preferences-store';

interface FakeResponse {
    statusCode: number;
    body: unknown;
    status(code: number): FakeResponse;
    json(payload: unknown): FakeResponse;
}

type Handler = (req: unknown, res: FakeResponse) => void;

function response(): FakeResponse {
    const res: FakeResponse = {
        statusCode: 200,
        body: undefined,
        status(code: number): FakeResponse {
            res.statusCode = code;
            return res;
        },
        json(payload: unknown): FakeResponse {
            res.body = payload;
            return res;
        },
    };
    return res;
}

/** The endpoint wired to a real store (given) and a fake auth guard that signs in `login` (or nobody). */
function endpointFor(store: QaapGitPreferencesStore, login: string | undefined, signedIn = true): {
    get: Handler; post: Handler;
} {
    const auth = {
        authenticate: (): { kind: string; login?: string } => signedIn ? { kind: 'authenticated', login } : { kind: 'unauthorized' },
        resolveUserLogin: (): string | undefined => login,
    };
    const configure = (routeMethod: 'get' | 'post'): Handler => {
        const endpoint = new QaapGitPreferencesEndpoint();
        Object.assign(endpoint, { store, auth });
        const routes = new Map<string, Handler>();
        endpoint.configure({
            get: (routePath: string, ...handlers: Handler[]) => routes.set(`get ${routePath}`, handlers[handlers.length - 1]),
            post: (routePath: string, ...handlers: Handler[]) => routes.set(`post ${routePath}`, handlers[handlers.length - 1]),
        } as never);
        return routes.get(`${routeMethod} ${QAAP_GIT_PREFERENCES_API_PATH}`)!;
    };
    return { get: configure('get'), post: configure('post') };
}

describe('QaapGitPreferencesEndpoint', () => {

    const envKeys = ['QAAP_PR_AUTOFIX', 'QAAP_TASK_PR', 'QAAP_WORKTREE_GC_DAYS'] as const;
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
        for (const key of envKeys) {
            saved[key] = process.env[key];
            delete process.env[key];
        }
    });

    afterEach(() => {
        for (const key of envKeys) {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        }
    });

    /** A store stub that keeps records per login, so the endpoint can be checked without SQLite. */
    const memoryStore = (): QaapGitPreferencesStore => {
        const records = new Map<string, Record<string, unknown>>();
        return {
            get: (login?: string) => ({ ...records.get(login ?? '') }),
            update: (login: string | undefined, patch: Record<string, unknown>) => {
                const next: Record<string, unknown> = { ...records.get(login ?? '') };
                for (const [key, value] of Object.entries(patch)) {
                    if (value === null) {
                        delete next[key];
                    } else {
                        next[key] = value;
                    }
                }
                records.set(login ?? '', next);
                return next;
            },
        } as unknown as QaapGitPreferencesStore;
    };

    it('refuses requests without a signed-in user (401)', () => {
        const { get, post } = endpointFor(memoryStore(), undefined, false);
        const getRes = response();
        get({}, getRes);
        expect(getRes.statusCode).to.equal(401);
        const postRes = response();
        post({ body: { pullRequestMode: 'draft' } }, postRes);
        expect(postRes.statusCode).to.equal(401);
    });

    it('answers GET with the user\'s preferences and the deployment capabilities', () => {
        process.env.QAAP_PR_AUTOFIX = '1';
        process.env.QAAP_TASK_PR = '1';
        process.env.QAAP_WORKTREE_GC_DAYS = '14';
        const store = memoryStore();
        store.update('ada', { pullRequestMode: 'draft' });
        const res = response();
        endpointFor(store, 'ada').get({}, res);
        expect(res.statusCode).to.equal(200);
        expect(res.body).to.deep.equal({
            preferences: { pullRequestMode: 'draft' },
            capabilities: { autofix: true, autofixMaxAttempts: 3, taskPullRequests: true, worktreeRetentionDays: 14 },
        });
    });

    it('reports the deployment flags off and the GC default when unset', () => {
        const res = response();
        endpointFor(memoryStore(), 'ada').get({}, res);
        expect(res.body).to.deep.equal({
            preferences: {},
            capabilities: { autofix: false, autofixMaxAttempts: 3, taskPullRequests: true, worktreeRetentionDays: 7 },
        });
        process.env.QAAP_TASK_PR = '0';
        process.env.QAAP_WORKTREE_GC_DAYS = '0';
        const off = response();
        endpointFor(memoryStore(), 'ada').get({}, off);
        expect((off.body as { capabilities: unknown }).capabilities).to.deep.equal({
            autofix: false, autofixMaxAttempts: 3, taskPullRequests: false, worktreeRetentionDays: 0,
        });
    });

    it('saves a valid POST for the signed-in user only', () => {
        const store = memoryStore();
        const res = response();
        endpointFor(store, 'ada').post({ body: { commitAuthorName: 'Ada', commitAuthorEmail: 'ada@example.com' } }, res);
        expect(res.statusCode).to.equal(200);
        expect((res.body as { preferences: unknown }).preferences).to.deep.equal({
            commitAuthorName: 'Ada', commitAuthorEmail: 'ada@example.com',
        });
        expect(store.get('grace')).to.deep.equal({});
    });

    it('answers bad input with 400 and an error, and stores nothing', () => {
        const store = memoryStore();
        const res = response();
        endpointFor(store, 'ada').post({ body: { worktreeRetentionDays: 5 } }, res);
        expect(res.statusCode).to.equal(400);
        expect(res.body).to.deep.equal({ error: '"worktreeRetentionDays" must be 7, 14, 30 or 0 (never).' });
        expect(store.get('ada')).to.deep.equal({});

        const missingBody = response();
        endpointFor(store, 'ada').post({}, missingBody);
        expect(missingBody.statusCode).to.equal(400);
    });

    it('answers 500 without the store detail when the store cannot write', () => {
        const store = {
            get: () => ({}),
            update: () => { throw new Error('disk full at /home/ada/.qaap'); },
        } as unknown as QaapGitPreferencesStore;
        const res = response();
        endpointFor(store, 'ada').post({ body: { pullRequestMode: 'draft' } }, res);
        expect(res.statusCode).to.equal(500);
        expect(res.body).to.deep.equal({ error: 'Could not save the Git preferences.' });
    });
});
