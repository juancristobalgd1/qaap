// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import express = require('@theia/core/shared/express');
import * as http from 'http';
import type { AddressInfo } from 'net';
import { PassThrough } from 'stream';
import {
    QAAP_AGENT_TERMINAL_API_PATH,
    QAAP_AGENT_TERMINAL_ROUTES,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-terminal-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import { QaapAgentTerminalEndpoint } from './qaap-agent-terminal-endpoint';
import { QaapAgentTerminalService, type QaapTrackableTerminalProcess } from './qaap-agent-terminal-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import { QaapToolGateService, type QaapToolGateEvaluationEnv } from './qaap-tool-gate-service';
import { resolveQaiqControlRequestAutoAction } from '../common/qaap-qaiq-control-auto-response';

function fakeProcess(id: number): QaapTrackableTerminalProcess & { emit(data: string): void } {
    const stream = new PassThrough();
    return {
        id,
        pid: 1000 + id,
        killed: false,
        write: () => undefined,
        kill: () => undefined,
        createOutputStream: () => stream,
        onExit: () => ({ dispose: () => undefined }),
        onError: () => ({ dispose: () => undefined }),
        emit: (data: string) => { stream.write(data); },
    };
}

describe('QaapAgentTerminalEndpoint & gate wiring', () => {
    let server: http.Server;
    let baseUrl: string;
    let tokens: QaapToolGateTokenService;
    let service: QaapAgentTerminalService;
    let tasks: Map<string, { id: string; cwd: string; readOnlyWorkspace?: boolean }>;
    let taskToConversation: Map<string, { conversationId: string }>;

    async function post(route: string, body: unknown, token?: string): Promise<{ status: number; body: Record<string, unknown> }> {
        const res = await fetch(`${baseUrl}${QAAP_AGENT_TERMINAL_API_PATH}${route}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(token ? { [QAAP_AGENT_DELEGATION_TOKEN_HEADER]: token } : {}),
            },
            body: JSON.stringify(body),
        });
        return { status: res.status, body: await res.json() as Record<string, unknown> };
    }

    before(async () => {
        tokens = new QaapToolGateTokenService();
        service = new QaapAgentTerminalService();
        tasks = new Map();
        taskToConversation = new Map();
        const endpoint = new QaapAgentTerminalEndpoint();
        Object.assign(endpoint, {
            tokens,
            terminals: service,
            store: {
                taskToConversation,
                findTaskById: (id: string) => tasks.get(id),
            },
        });
        const app = express();
        endpoint.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });

    it('authenticates terminal scope, allows list/read in read-only turns, and blocks mutations in read-only turns', async () => {
        const proc = fakeProcess(42);
        service.trackProcess(proc, 'alice', 42, { cwd: '/repo', title: 'Main' });
        proc.emit('hello from terminal\n');

        tasks.set('task-ro', { id: 'task-ro', cwd: '/repo', readOnlyWorkspace: true });
        taskToConversation.set('task-ro', { conversationId: 'conv-1' });
        const roToken = tokens.issueAgentMcp('task-ro', 'alice', '/repo', ['terminal'], 0)!.token;

        const wrongScopeToken = tokens.issueAgentMcp('task-other', 'alice', '/repo', ['preview'], 0)!.token;
        expect((await post(QAAP_AGENT_TERMINAL_ROUTES.list, {}, wrongScopeToken)).status).to.equal(403);
        expect((await post(QAAP_AGENT_TERMINAL_ROUTES.list, {}, 'bad-token')).status).to.equal(401);

        const listed = await post(QAAP_AGENT_TERMINAL_ROUTES.list, {}, roToken);
        expect(listed.status).to.equal(200);
        expect((listed.body.terminals as Array<{ terminalId: number }>)[0].terminalId).to.equal(42);

        const read = await post(QAAP_AGENT_TERMINAL_ROUTES.read, { terminalId: 42 }, roToken);
        expect(read.status).to.equal(200);
        expect(read.body.lines).to.deep.equal(['hello from terminal']);

        const blockedWrite = await post(QAAP_AGENT_TERMINAL_ROUTES.write, { terminalId: 42, input: 'ls' }, roToken);
        expect(blockedWrite.status).to.equal(403);
        expect(blockedWrite.body.code).to.equal('read-only');
    });

    it('auto-allows terminal MCP calls for the task server and blocks write ops in read-only turns at the tool gate', async () => {
        const gate = new QaapToolGateService();
        const SERVER = 'qaaq_0123456789abcdef';
        const baseEnv = (extra: Partial<QaapToolGateEvaluationEnv> = {}): QaapToolGateEvaluationEnv => ({
            taskId: 't-1',
            owner: 'alice',
            workspace: '/repo',
            autoApprove: false,
            readOnlyWorkspace: false,
            delegationServer: SERVER,
            askTtlSec: 0,
            ask: async () => 'reject',
            ...extra,
        });
        const call = (rawToolName: string): Parameters<QaapToolGateService['evaluate']>[0] => ({
            agentId: 'codex',
            toolKind: 'other',
            rawToolName,
            input: {},
            cwd: '/repo',
        });

        expect((await gate.evaluate(call(`mcp__${SERVER}__terminal_list`), baseEnv())).kind).to.equal('allow');
        expect((await gate.evaluate(call(`mcp__${SERVER}__terminal_write`), baseEnv())).kind).to.equal('allow');
        expect((await gate.evaluate(call(`mcp__${SERVER}__terminal_read`), baseEnv({ readOnlyWorkspace: true }))).kind).to.equal('allow');
        expect((await gate.evaluate(call(`mcp__${SERVER}__terminal_write`), baseEnv({ readOnlyWorkspace: true }))).kind).to.equal('deny');
        expect((await gate.evaluate(call('mcp__qaaq_ffffffffffffffff__terminal_list'), baseEnv())).kind).to.equal('deny');
        expect(resolveQaiqControlRequestAutoAction('claude -p', false, {
            requestId: 'r-1',
            toolName: `mcp__${SERVER}__terminal_create`,
            toolInput: {},
        }, { delegationServer: SERVER })).to.equal('allow');
    });
});
