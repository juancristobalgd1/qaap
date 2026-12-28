// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import type { Request, Response } from '@theia/core/shared/express';
import {
    QAAP_AGENT_OFFICE_NOT_OPEN_MESSAGE,
    QAAP_AGENT_OFFICE_READ_MAX_CHARS,
    QAAP_AGENT_OFFICE_RESULT_NOTES,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import { QaapAgentOfficeEndpoint, capOfficeResult } from './qaap-agent-office-endpoint';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

interface FakeTask {
    readonly cwd: string;
    readonly readOnlyWorkspace?: boolean;
    readonly delegationRole?: 'parent' | 'child';
}

interface Dispatch {
    readonly owner: string;
    readonly command: Record<string, unknown>;
    readonly timeoutMs?: number;
}

type Outcome = { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: string } | undefined;

class TestEndpoint extends QaapAgentOfficeEndpoint {
    envValues: NodeJS.ProcessEnv = { QAAP_PLUGINS: '1' };
    readonly dispatches: Dispatch[] = [];
    outcome: Outcome = undefined;
    authKind: 'authenticated' | 'unauthorized' = 'authenticated';
    ownedRoot = '';
    readonly tasks = new Map<string, FakeTask>();
    readonly conversations = new Map<string, { cwd: string; parentConversationId?: string }>();
    readonly turns = new Map<string, { conversationId: string; userMessageId: string }>();

    constructor(readonly tokenService: QaapToolGateTokenService) {
        super();
        const self = this as unknown as Record<string, unknown>;
        self.tokens = tokenService;
        self.store = {
            taskToConversation: this.turns,
            findTaskById: (id: string) => this.tasks.get(id),
            get: (id: string) => this.conversations.get(id),
        };
        self.auth = {
            authenticate: () => ({ kind: this.authKind, userLogin: 'alice' }),
            ownsWorkspacePath: (_ctx: unknown, cwd: string) => cwd.startsWith(this.ownedRoot),
            resolveOwnedRepositoryCwd: (_ctx: unknown, cwd: string) => cwd.startsWith(this.ownedRoot) ? { kind: 'ok', cwd } : { kind: 'denied' },
        };
        self.liveBroker = {
            dispatchOfficeCommand: async (owner: string, command: Record<string, unknown>, timeoutMs?: number) => {
                this.dispatches.push({ owner, command, timeoutMs });
                return this.outcome;
            },
        };
    }

    protected override env(): NodeJS.ProcessEnv {
        return this.envValues;
    }

    /** Calls the shim route handler for `operation`. */
    async agent(operation: string, token: string | undefined, body: unknown = {}): Promise<{ status: number; json: Record<string, unknown> }> {
        let status = 200;
        let json: Record<string, unknown> = {};
        const res = {
            headersSent: false,
            status(code: number): unknown {
                status = code;
                return res;
            },
            json(value: Record<string, unknown>): unknown {
                json = value;
                res.headersSent = true;
                return res;
            },
        };
        const req = {
            path: `/qaap/api/agent-office/${operation}`,
            body,
            header: (name: string) => name.toLowerCase() === 'x-qaap-delegation-token' ? token : undefined,
        } as unknown as Request;
        await (this as unknown as { handle(req: Request, res: Response, op: string): Promise<void> })
            .handle(req, res as unknown as Response, operation);
        return { status, json };
    }

    /** Calls the signed-in file route; resolves with the status and the streamed bytes (or the JSON error). */
    file(query: Record<string, unknown>): Promise<{ status: number; headers: Record<string, string>; body: string; json?: Record<string, unknown> }> {
        const headers: Record<string, string> = {};
        let status = 200;
        let json: Record<string, unknown> | undefined;
        const res = Object.assign(new PassThrough(), {
            status(code: number): unknown {
                status = code;
                return res;
            },
            setHeader(name: string, value: string): void {
                headers[name.toLowerCase()] = value;
            },
            json(value: Record<string, unknown>): unknown {
                json = value;
                res.end();
                return res;
            },
        });
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        return new Promise(resolve => {
            res.on('end', () => resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8'), json }));
            (this as unknown as { handleFile(req: Request, res: Response): void })
                .handleFile({ query, header: () => undefined } as unknown as Request, res as unknown as Response);
        });
    }
}

describe('QaapAgentOfficeEndpoint', () => {
    let root: string;
    let outside: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-office-ep-'));
        outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-office-out-'));
        fs.mkdirSync(path.join(root, 'reports'));
        fs.writeFileSync(path.join(root, 'reports', 'review.pdf'), 'PDFDATA');
        fs.writeFileSync(path.join(root, 'notes.txt'), 'plain');
        fs.writeFileSync(path.join(outside, 'secret.pdf'), 'SECRET');
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    });

    function setup(task: FakeTask = { cwd: '' }, conversation: { cwd: string; parentConversationId?: string } = { cwd: '' }): { endpoint: TestEndpoint; token: string } {
        const tokens = new QaapToolGateTokenService();
        const endpoint = new TestEndpoint(tokens);
        const cwd = task.cwd || root;
        endpoint.ownedRoot = root;
        endpoint.tasks.set('task-1', { ...task, cwd });
        endpoint.turns.set('task-1', { conversationId: 'conv-1', userMessageId: 'm1' });
        endpoint.conversations.set('conv-1', { ...conversation, cwd: conversation.cwd || cwd });
        const token = tokens.issueAgentMcp('task-1', 'alice', cwd, ['office'])!.token;
        return { endpoint, token };
    }

    it('opens a workspace file: dispatches the validated relative path and the viewer (no absolute root), and returns the viewer result', async () => {
        const { endpoint, token } = setup();
        endpoint.outcome = { ok: true, result: { app: 'pdf', file: 'reports/review.pdf', location: { page: 1, label: 'page 1 of 2' }, truncated: false, note: 'n' } };
        const result = await endpoint.agent('open', token, { path: 'reports/review.pdf' });
        expect(result.status).to.equal(200);
        expect(result.json.app).to.equal('pdf');
        expect(endpoint.dispatches).to.have.lengthOf(1);
        const [dispatch] = endpoint.dispatches;
        expect(dispatch.owner).to.equal('alice');
        expect(dispatch.timeoutMs).to.equal(18_000);
        expect(dispatch.command).to.deep.include({
            conversationId: 'conv-1',
            operation: 'open',
            request: { path: 'reports/review.pdf', app: 'pdf' },
            action: { kind: 'open', args: ['review.pdf'] },
        });
        expect(dispatch.command).to.not.have.property('cwdKey');
        expect(JSON.stringify(dispatch.command)).to.not.include(root);
    });

    it('refuses bad paths, escapes, symlinks out of the workspace and other files, without dispatching anything', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const { endpoint, token } = setup();
        fs.symlinkSync(path.join(outside, 'secret.pdf'), path.join(root, 'linked.pdf'));
        fs.symlinkSync(outside, path.join(root, 'linked-dir'));
        const cases: Array<[string, unknown, number, string]> = [
            ['escape', { path: '../secret.pdf' }, 400, 'invalid-request'],
            ['absolute', { path: path.join(outside, 'secret.pdf') }, 400, 'invalid-request'],
            ['wrong extension', { path: 'notes.txt' }, 400, 'invalid-request'],
            ['symlink to a file outside', { path: 'linked.pdf' }, 403, 'forbidden'],
            ['file through a symlinked folder', { path: 'linked-dir/secret.pdf' }, 403, 'forbidden'],
            ['missing file', { path: 'nope.pdf' }, 404, 'not-found'],
            ['unknown field', { path: 'reports/review.pdf', page: 2 }, 400, 'invalid-request'],
            ['app that does not match', { path: 'reports/review.pdf', app: 'documents' }, 400, 'invalid-request'],
        ];
        for (const [label, body, status, code] of cases) {
            const result = await endpoint.agent('open', token, body);
            expect(result.status, label).to.equal(status);
            expect(result.json.code, label).to.equal(code);
        }
        expect(endpoint.dispatches).to.have.lengthOf(0);
    });

    it('checks a workbook edit before dispatch and requires the viewer to confirm the same file', async () => {
        const { endpoint, token } = setup();
        const edit = { path: 'report.xlsx', sheet: 'Data', cell: 'B3', values: [['=SUM(B1:B2)']] };
        expect((await endpoint.agent('write_cells', token, { ...edit, path: '../other.xlsx' })).status).to.equal(400);
        expect((await endpoint.agent('write_cells', token, { ...edit, values: [[{}]] })).status).to.equal(400);
        expect(endpoint.dispatches).to.have.lengthOf(0);
        endpoint.outcome = { ok: true, result: { app: 'spreadsheets', workspacePath: 'another.xlsx' } };
        expect((await endpoint.agent('write_cells', token, edit)).status).to.equal(422);
        endpoint.outcome = { ok: true, result: { app: 'spreadsheets', workspacePath: edit.path } };
        expect((await endpoint.agent('write_cells', token, edit)).status).to.equal(200);
        expect(endpoint.dispatches[1].command.request).to.deep.equal(edit);
    });

    it('lets a plan-mode turn read the viewer but never open a file in it', async () => {
        const { endpoint, token } = setup({ cwd: '', readOnlyWorkspace: true });
        const refused = await endpoint.agent('open', token, { path: 'reports/review.pdf' });
        expect(refused.status).to.equal(403);
        expect(refused.json.code).to.equal('read-only');
        expect((await endpoint.agent('create', token, { path: 'a.xlsx' })).status).to.equal(403);
        expect((await endpoint.agent('write_cells', token, { path: 'a.xlsx', sheet: 'Data', cell: 'A1', values: [[1]] })).status).to.equal(403);
        expect(endpoint.dispatches).to.have.lengthOf(0);

        endpoint.outcome = { ok: true, result: { app: 'pdf', truncated: false, note: '' } };
        expect((await endpoint.agent('state', token)).status).to.equal(200);
        expect((await endpoint.agent('read', token, { range: 'page 1' })).status).to.equal(200);
        expect((await endpoint.agent('goto', token, { page: 2 })).json.code).to.equal('read-only');
        expect((await endpoint.agent('find', token, { query: 'x' })).json.code).to.equal('read-only');
        expect(endpoint.dispatches.map(dispatch => dispatch.command.operation)).to.deep.equal(['state', 'read']);
    });

    it('points a delegated child at its parent\'s viewer, read-only', async () => {
        const child = path.join(root, 'wt-child');
        fs.mkdirSync(child);
        const { endpoint, token } = setup({ cwd: child, delegationRole: 'child' }, { cwd: child, parentConversationId: 'parent-1' });
        endpoint.conversations.set('parent-1', { cwd: root });
        endpoint.outcome = { ok: true, result: { app: 'pdf', truncated: false, note: '' } };
        expect((await endpoint.agent('open', token, { path: 'reports/review.pdf' })).json.code).to.equal('read-only');
        expect((await endpoint.agent('state', token)).status).to.equal(200);
        expect(endpoint.dispatches[0].command).to.deep.include({ conversationId: 'parent-1', operation: 'state' });
    });

    it('answers 409 when no Office viewer answers, and 422 when the viewer reports an error', async () => {
        const { endpoint, token } = setup();
        const notOpen = await endpoint.agent('state', token);
        expect(notOpen.status).to.equal(409);
        expect(notOpen.json.error).to.equal(QAAP_AGENT_OFFICE_NOT_OPEN_MESSAGE);
        endpoint.outcome = { ok: false, error: 'The page is not loaded yet.' };
        const failed = await endpoint.agent('goto', token, { page: 3 });
        expect(failed.status).to.equal(422);
        expect(failed.json).to.deep.equal({ error: 'The page is not loaded yet.', code: 'viewer-error' });
    });

    it('is off without QAAP_PLUGINS or with QAAP_AGENT_OFFICE_TOOLS=0, and refuses missing, gate, preview and delegation-only tokens', async () => {
        const { endpoint, token } = setup();
        endpoint.envValues = {};
        expect((await endpoint.agent('state', token)).status).to.equal(404);
        endpoint.envValues = { QAAP_PLUGINS: '1', QAAP_AGENT_OFFICE_TOOLS: '0' };
        expect((await endpoint.agent('state', token)).status).to.equal(404);

        endpoint.envValues = { QAAP_PLUGINS: '1' };
        expect((await endpoint.agent('state', undefined)).status).to.equal(401);
        const gate = endpoint.tokenService.issue('task-1', 'alice', root);
        expect((await endpoint.agent('state', gate)).status).to.equal(403);
        const previewOnly = endpoint.tokenService.issueAgentMcp('task-1', 'alice', root, ['preview'])!.token;
        const refused = await endpoint.agent('state', previewOnly);
        expect(refused.status).to.equal(403);
        expect(refused.json.error).to.include('no office tools');
        const delegateOnly = endpoint.tokenService.issueAgentMcp('task-1', 'alice', root, ['delegate'])!.token;
        expect((await endpoint.agent('state', delegateOnly)).status).to.equal(403);
        expect(endpoint.dispatches).to.have.lengthOf(0);
    });

    it('refuses a token of another tenant on a tenant backend, and a tenant backend without its login', async () => {
        const { endpoint, token } = setup();
        endpoint.envValues = { QAAP_PLUGINS: '1', QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'bob' };
        expect((await endpoint.agent('state', token)).status).to.equal(403);
        endpoint.envValues = { QAAP_PLUGINS: '1', QAAP_TENANT_BACKEND_MODE: '1' };
        expect((await endpoint.agent('state', token)).status).to.equal(403);
    });

    it('validates the body before dispatching', async () => {
        const { endpoint, token } = setup();
        expect((await endpoint.agent('find', token, {})).status).to.equal(400);
        expect((await endpoint.agent('goto', token, { page: 1, slide: 2 })).status).to.equal(400);
        expect((await endpoint.agent('read', token, { range: 'x'.repeat(80) })).status).to.equal(400);
        expect(endpoint.dispatches).to.have.lengthOf(0);
    });

    it('serves the file to its signed-in owner with the viewer\'s content type and no caching', async () => {
        const { endpoint } = setup();
        endpoint.ownedRoot = root;
        const result = await endpoint.file({ conversationId: 'conv-1', path: 'reports/review.pdf' });
        expect(result.status).to.equal(200);
        expect(result.headers['content-type']).to.equal('application/pdf');
        expect(result.headers['cache-control']).to.equal('no-store');
        expect(result.headers['x-content-type-options']).to.equal('nosniff');
        expect(result.headers['content-length']).to.equal('7');
        expect(result.body).to.equal('PDFDATA');
    });

    it('tells the revision of a file without sending it, and a change gives another one', async () => {
        const { endpoint } = setup();
        endpoint.ownedRoot = root;
        const ask = async (): Promise<string> => (await endpoint.file({ conversationId: 'conv-1', path: 'reports/review.pdf', revision: '1' })).json!.revision as string;
        const first = await ask();
        expect(first).to.match(/^".+"$/);
        expect(await ask()).to.equal(first);
        fs.writeFileSync(path.join(root, 'reports', 'review.pdf'), 'OTHER DATA');
        expect(await ask()).to.not.equal(first);
        endpoint.ownedRoot = `${root}-not-mine`;
        expect((await endpoint.file({ conversationId: 'conv-1', path: 'reports/review.pdf', revision: '1' })).status).to.equal(403);
    });

    it('reads the project of a chat that has not started, for its owner only', async () => {
        const { endpoint } = setup();
        endpoint.ownedRoot = root;
        expect((await endpoint.file({ cwd: root, path: 'reports/review.pdf' })).status).to.equal(200);
        expect((await endpoint.file({ cwd: outside, path: 'secret.pdf' })).status).to.equal(403);
        // A conversation always decides the folder.
        expect((await endpoint.file({ conversationId: 'nope', cwd: root, path: 'reports/review.pdf' })).status).to.equal(404);
        endpoint.authKind = 'unauthorized';
        expect((await endpoint.file({ cwd: root, path: 'reports/review.pdf' })).status).to.equal(401);
    });

    it('refuses the file route to anonymous users, other owners, unknown conversations, escapes and symlinks out', async function () {
        if (process.platform === 'win32') {
            this.skip();
        }
        const { endpoint } = setup();
        endpoint.authKind = 'unauthorized';
        expect((await endpoint.file({ conversationId: 'conv-1', path: 'reports/review.pdf' })).status).to.equal(401);
        endpoint.authKind = 'authenticated';
        endpoint.ownedRoot = `${root}-not-mine`;
        expect((await endpoint.file({ conversationId: 'conv-1', path: 'reports/review.pdf' })).status).to.equal(403);
        endpoint.ownedRoot = root;
        expect((await endpoint.file({ conversationId: 'nope', path: 'reports/review.pdf' })).status).to.equal(404);
        expect((await endpoint.file({ conversationId: 'conv-1', path: '../secret.pdf' })).status).to.equal(400);
        expect((await endpoint.file({ conversationId: 'conv-1' })).status).to.equal(400);
        fs.symlinkSync(path.join(outside, 'secret.pdf'), path.join(root, 'linked.pdf'));
        expect((await endpoint.file({ conversationId: 'conv-1', path: 'linked.pdf' })).status).to.equal(403);
    });

    it('answers 404 to the file route while the office tools are off', async () => {
        const { endpoint } = setup();
        endpoint.envValues = {};
        expect((await endpoint.file({ conversationId: 'conv-1', path: 'reports/review.pdf' })).status).to.equal(404);
    });

    describe('capOfficeResult', () => {
        it('caps the text of a read at the read limit and marks it truncated', () => {
            const capped = capOfficeResult({ app: 'documents', text: 'a'.repeat(QAAP_AGENT_OFFICE_READ_MAX_CHARS + 500), truncated: false }) as Record<string, unknown>;
            expect((capped.text as string).length).to.equal(QAAP_AGENT_OFFICE_READ_MAX_CHARS);
            expect(capped.truncated).to.equal(true);
        });

        it('keeps whole spreadsheet rows within the cell cap and marks the rest truncated', () => {
            const row = Array.from({ length: 1000 }, () => 'x').join('\t');
            const capped = capOfficeResult({ app: 'spreadsheets', tsv: [row, row, row].join('\n'), truncated: false }) as Record<string, unknown>;
            expect((capped.tsv as string).split('\n')).to.have.lengthOf(2);
            expect(capped.truncated).to.equal(true);
        });

        it('leaves a small result as it is', () => {
            const small = { app: 'pdf', text: 'Hello', truncated: false };
            expect(capOfficeResult(small)).to.deep.equal(small);
        });
    });
});

describe('QaapAgentOfficeEndpoint viewer results', () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-office-result-'));
        fs.writeFileSync(path.join(root, 'review.pdf'), 'PDFDATA');
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    function setupResults(): { endpoint: TestEndpoint; token: string } {
        const tokens = new QaapToolGateTokenService();
        const endpoint = new TestEndpoint(tokens);
        endpoint.ownedRoot = root;
        endpoint.tasks.set('task-1', { cwd: root });
        endpoint.turns.set('task-1', { conversationId: 'conv-1', userMessageId: 'm1' });
        endpoint.conversations.set('conv-1', { cwd: root });
        const token = tokens.issueAgentMcp('task-1', 'alice', root, ['office'])!.token;
        return { endpoint, token };
    }

    it('answers with the checked result only: a malformed viewer result is a 422, a long read is capped', async () => {
        const { endpoint, token } = setupResults();
        endpoint.outcome = { ok: true, result: { app: 'pdf', location: { page: 'two', label: 'page two' } } };
        const malformed = await endpoint.agent('goto', token, { page: 2 });
        expect(malformed.status).to.equal(422);
        expect(malformed.json.code).to.equal('viewer-error');

        endpoint.outcome = { ok: true, result: { app: 'documents', text: 'v'.repeat(QAAP_AGENT_OFFICE_READ_MAX_CHARS + 10), truncated: false } };
        const long = await endpoint.agent('read', token, {});
        expect(long.status).to.equal(200);
        expect(String(long.json.text)).to.have.lengthOf(QAAP_AGENT_OFFICE_READ_MAX_CHARS);
        expect(long.json.truncated).to.equal(true);
        // A cut read says so in its note, after the fixed note.
        expect(long.json.note).to.contain(QAAP_AGENT_OFFICE_RESULT_NOTES.read);
        expect(long.json.note).to.contain('cut to fit');
    });
});
