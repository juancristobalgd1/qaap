// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Request, Response } from '@theia/core/shared/express';
import type { QaapAgentBackgroundJob } from '@theia/qaap-shared-core/lib/common/qaap-agent-background-job';
import { QAAP_AGENT_BG_TOKEN_HEADER } from '../common/qaap-agent-bg-protocol';
import type { QaapAgentBackgroundJobCaller } from './qaap-agent-background-job-service';
import { QaapAgentBgEndpoint } from './qaap-agent-bg-endpoint';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

class TestableBgEndpoint extends QaapAgentBgEndpoint {
    overrideEnv: NodeJS.ProcessEnv = {};

    async call(route: 'run' | 'status' | 'logs' | 'stop', req: Request, res: Response): Promise<void> {
        try {
            if (route === 'run') {
                await this.handleRun(req, res);
            } else if (route === 'status') {
                this.handleStatus(req, res);
            } else if (route === 'logs') {
                this.handleLogs(req, res);
            } else {
                this.handleStop(req, res);
            }
        } catch (error) {
            this.sendError(res, error);
        }
    }

    protected override env(): NodeJS.ProcessEnv {
        return this.overrideEnv;
    }
}

function makeReq(token: string | undefined, body: unknown = {}): Request {
    return { body, header: (name: string) => name.toLowerCase() === QAAP_AGENT_BG_TOKEN_HEADER ? token : undefined } as unknown as Request;
}

function makeRes(): { readonly statusCode: number; readonly body: unknown; res: Response } {
    const out = { statusCode: 200, body: undefined as unknown };
    const res = {
        headersSent: false,
        status(code: number) {
            out.statusCode = code;
            return res;
        },
        json(payload: unknown) {
            out.body = payload;
            (res as { headersSent: boolean }).headersSent = true;
            return res;
        },
    } as unknown as Response;
    return { get statusCode() { return out.statusCode; }, get body() { return out.body; }, res };
}

describe('QaapAgentBgEndpoint', () => {
    function createHarness(options: {
        readonly readOnly?: boolean;
        readonly conversationId?: string;
        /** Extra jobs of conversation `conv-a`, after its running `bg-1`. */
        readonly extraJobs?: readonly QaapAgentBackgroundJob[];
    } = {}): {
        endpoint: TestableBgEndpoint;
        tokens: QaapToolGateTokenService;
        bgToken: string;
        started: Array<{ caller: QaapAgentBackgroundJobCaller; command: string; kind?: 'watch' }>;
        observed: Array<{ conversationId: string; ids: readonly string[] | undefined }>;
    } {
        const tokens = new QaapToolGateTokenService();
        const bgToken = tokens.issueAgentBg('t1', 'alice', '/repo');
        const started: Array<{ caller: QaapAgentBackgroundJobCaller; command: string; kind?: 'watch' }> = [];
        const observed: Array<{ conversationId: string; ids: readonly string[] | undefined }> = [];
        const jobsByConversation = new Map<string, QaapAgentBackgroundJob[]>([
            ['conv-a', [{ id: 'bg-1', command: 'npm ci', startedAt: 1, state: 'running', logPath: '/tmp/a/bg-1.log' }, ...(options.extraJobs ?? [])]],
            ['conv-b', [{ id: 'bg-1', command: 'secret', startedAt: 1, state: 'running', logPath: '/tmp/b/bg-1.log' }]],
        ]);
        const endpoint = new TestableBgEndpoint();
        Object.assign(endpoint, {
            tokens,
            store: {
                findTaskById: (id: string) => id === 't1' ? { id: 't1', cwd: '/repo', readOnlyWorkspace: options.readOnly } : undefined,
                taskToConversation: new Map([['t1', { conversationId: options.conversationId ?? 'conv-a' }]]),
            },
            jobs: {
                start: async (callerArg: QaapAgentBackgroundJobCaller, command: string, kind?: 'watch') => {
                    started.push({ caller: callerArg, command, ...(kind ? { kind } : {}) });
                    return { id: 'bg-2', command, startedAt: 2, state: 'running', logPath: '/tmp/a/bg-2.log' };
                },
                list: (conversationId: string) => jobsByConversation.get(conversationId) ?? [],
                find: (conversationId: string, id: string) => jobsByConversation.get(conversationId)?.find(job => job.id === id),
                readLog: () => 'tail',
                stop: (conversationId: string, id: string) => jobsByConversation.get(conversationId)?.find(job => job.id === id),
                markObserved: (conversationId: string, ids?: readonly string[]) => {
                    observed.push({ conversationId, ids });
                },
            },
        });
        return { endpoint, tokens, bgToken, started, observed };
    }

    it('starts a job for the token\'s own task and conversation, ignoring any body-supplied identity', async () => {
        const h = createHarness();
        const out = makeRes();
        await h.endpoint.call('run', makeReq(h.bgToken, { command: 'npm install', conversationId: 'conv-b', cwd: '/etc' }), out.res);
        expect(out.statusCode).to.equal(200);
        expect(h.started).to.deep.equal([{ caller: { conversationId: 'conv-a', taskId: 't1', cwd: '/repo' }, command: 'npm install' }]);
        expect(JSON.stringify(out.body)).not.to.contain('logPath');
    });

    it('passes a watch kind to the service, sends no kind for a job, and refuses any other kind with 400', async () => {
        const h = createHarness();
        const watch = makeRes();
        await h.endpoint.call('run', makeReq(h.bgToken, { command: 'gh run watch 1', kind: 'watch' }), watch.res);
        expect(watch.statusCode).to.equal(200);
        const job = makeRes();
        await h.endpoint.call('run', makeReq(h.bgToken, { command: 'npm ci', kind: 'job' }), job.res);
        expect(job.statusCode).to.equal(200);
        const bogus = makeRes();
        await h.endpoint.call('run', makeReq(h.bgToken, { command: 'npm ci', kind: 'daemon' }), bogus.res);
        expect(bogus.statusCode).to.equal(400);
        const notString = makeRes();
        await h.endpoint.call('run', makeReq(h.bgToken, { command: 'npm ci', kind: 1 }), notString.res);
        expect(notString.statusCode).to.equal(400);
        expect(h.started).to.deep.equal([
            { caller: { conversationId: 'conv-a', taskId: 't1', cwd: '/repo' }, command: 'gh run watch 1', kind: 'watch' },
            { caller: { conversationId: 'conv-a', taskId: 't1', cwd: '/repo' }, command: 'npm ci' },
        ]);
    });

    it('never hands the agent a log path (status, logs and stop read through the CLI instead)', async () => {
        const h = createHarness();
        for (const [route, body] of [['status', {}], ['status', { id: 'bg-1' }], ['logs', { id: 'bg-1' }], ['stop', { id: 'bg-1' }]] as const) {
            const out = makeRes();
            await h.endpoint.call(route, makeReq(h.bgToken, body), out.res);
            expect(out.statusCode, route).to.equal(200);
            expect(JSON.stringify(out.body), route).not.to.contain('/tmp/a/bg-1.log');
        }
    });

    it('marks the ended jobs the agent looks at as observed (status by id or for all, logs by id) and never shows the report flag', async () => {
        const ended: QaapAgentBackgroundJob = { id: 'bg-2', command: 'npm test', startedAt: 1, state: 'succeeded', exitCode: 0, endedAt: 2, logPath: '/tmp/a/bg-2.log', reportPending: true };
        const h = createHarness({ extraJobs: [ended] });
        for (const [route, body] of [['status', { id: 'bg-2' }], ['status', {}], ['logs', { id: 'bg-2' }]] as const) {
            const out = makeRes();
            await h.endpoint.call(route, makeReq(h.bgToken, body), out.res);
            expect(out.statusCode, route).to.equal(200);
            expect(JSON.stringify(out.body), route).not.to.contain('reportPending');
        }
        expect(h.observed).to.deep.equal([
            { conversationId: 'conv-a', ids: ['bg-2'] },
            { conversationId: 'conv-a', ids: undefined },
            { conversationId: 'conv-a', ids: ['bg-2'] },
        ]);
    });

    it('lists only the caller conversation\'s jobs', async () => {
        const h = createHarness();
        const out = makeRes();
        await h.endpoint.call('status', makeReq(h.bgToken), out.res);
        expect((out.body as { jobs: QaapAgentBackgroundJob[] }).jobs.map(job => job.command)).to.deep.equal(['npm ci']);
    });

    it('refuses invalid tokens, other scopes, read-only turns for run/stop, and the disabled flag', async () => {
        const h = createHarness();
        const gate = h.tokens.issue('t1', 'alice', '/repo');
        const invalid = makeRes();
        await h.endpoint.call('run', makeReq('nope', { command: 'x' }), invalid.res);
        expect(invalid.statusCode).to.equal(401);
        const wrongScope = makeRes();
        await h.endpoint.call('run', makeReq(gate, { command: 'x' }), wrongScope.res);
        expect(wrongScope.statusCode).to.equal(403);

        const ro = createHarness({ readOnly: true });
        const refused = makeRes();
        await ro.endpoint.call('run', makeReq(ro.bgToken, { command: 'x' }), refused.res);
        expect(refused.statusCode).to.equal(403);
        const status = makeRes();
        await ro.endpoint.call('status', makeReq(ro.bgToken), status.res);
        expect(status.statusCode).to.equal(200);

        h.endpoint.overrideEnv = { QAAP_AGENT_BG_CLI: '0' };
        const disabled = makeRes();
        await h.endpoint.call('status', makeReq(h.bgToken), disabled.res);
        expect(disabled.statusCode).to.equal(404);
    });

    it('refuses a token from another tenant on a tenant backend', async () => {
        const h = createHarness();
        h.endpoint.overrideEnv = { QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'bob' };
        const out = makeRes();
        await h.endpoint.call('status', makeReq(h.bgToken), out.res);
        expect(out.statusCode).to.equal(403);
    });

    it('gzip-compresses large POST /logs responses when Accept-Encoding includes gzip', async () => {
        const zlib = await import('zlib');
        const h = createHarness();
        const bigLog = Array.from({ length: 200 }, (_, i) => `INFO line ${i}: compiled module-${i}.ts`).join('\n');
        Object.assign((h.endpoint as unknown as { jobs: { readLog: () => string } }).jobs, { readLog: () => bigLog });

        const headers: Record<string, string | string[]> = {};
        let ended: Buffer | undefined;
        let finish!: () => void;
        const done = new Promise<void>(resolve => { finish = resolve; });
        const res = {
            headersSent: false,
            getHeader: (name: string) => headers[name.toLowerCase()],
            setHeader: (name: string, value: string | string[]) => { headers[name.toLowerCase()] = value; return res; },
            status() { return res; },
            json() { finish(); return res; },
            end(chunk: Buffer | string) {
                ended = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
                finish();
                return res;
            },
        } as unknown as Response;
        const req = {
            body: { id: 'bg-1' },
            headers: { 'accept-encoding': 'gzip' },
            header: (name: string) => name.toLowerCase() === QAAP_AGENT_BG_TOKEN_HEADER ? h.bgToken : undefined,
        } as unknown as Request;

        await h.endpoint.call('logs', req, res);
        await done;
        expect(headers['content-encoding']).to.equal('gzip');
        expect(headers['vary']).to.equal('Accept-Encoding');
        const parsed = JSON.parse(zlib.gunzipSync(ended!).toString('utf8')) as { id: string; log: string };
        expect(parsed.id).to.equal('bg-1');
        expect(parsed.log).to.equal(bigLog);
    });

    it('validates job ids and command bodies', async () => {
        const h = createHarness();
        const badId = makeRes();
        await h.endpoint.call('logs', makeReq(h.bgToken, { id: '../../etc/passwd' }), badId.res);
        expect(badId.statusCode).to.equal(400);
        const noCommand = makeRes();
        await h.endpoint.call('run', makeReq(h.bgToken, {}), noCommand.res);
        expect(noCommand.statusCode).to.equal(400);
        const missing = makeRes();
        await h.endpoint.call('status', makeReq(h.bgToken, { id: 'bg-9' }), missing.res);
        expect(missing.statusCode).to.equal(404);
    });
});
