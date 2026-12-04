// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import type { AddressInfo } from 'net';
import { expect } from 'chai';
import { WebSocket as WsClient } from 'ws';
import { WsRequestValidator, WsRequestValidatorContribution } from '@theia/core/lib/node/ws-request-validators';
import { QaapRawWebSocketUpgradeGate } from '@theia/qaap-shared-core/lib/node/qaap-raw-websocket-upgrade-gate';
import { QAAP_AGENT_CONVERSATION_WS_PATH } from '../common/qaap-agent-conversation-ws';
import { QAAP_AGENT_TASK_API_PATH } from '../common/qaap-agent-task';
import { QaapAgentConversationEndpoint } from './qaap-agent-conversation-endpoint';
import { QaapAgentTaskEndpoint } from './qaap-agent-task-endpoint';

/**
 * The attack on the single-user modes: the desktop's local backend and the backend on an SSH server run with `QAAP_SKIP_AUTH=1`, where
 * `auth.authenticate` answers `skip` for every caller. Before the validators were put in front of the raw WebSocket listeners of the agent
 * streams, anyone who reached the port (another user of the shared server, the JavaScript of a remote window) was handed a snapshot of every task
 * and conversation, and could cancel any of them.
 */
describe('The raw WebSocket streams of the agents and Theia\'s WebSocket validators', function (): void {
    this.timeout(10_000);

    /** What QaapRemoteConnectionGuard (the SSH server's cookie) or the Electron token validator (the desktop) decide, reduced to a cookie. */
    const connectionCookie: WsRequestValidatorContribution = {
        allowWsUpgrade: request => request.headers.cookie === 'qaap-remote-1234=token'
    };

    const skipAuth = {
        authenticate: () => ({ kind: 'skip', userLogin: 'local' }),
        resolveUserLogin: () => 'local',
        ownsWorkspacePath: () => true,
    };

    const servers: http.Server[] = [];
    afterEach(async () => {
        await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
    });

    function gate(contributions: WsRequestValidatorContribution[]): QaapRawWebSocketUpgradeGate {
        const validator = new WsRequestValidator();
        Object.assign(validator, { requestValidators: { getContributions: () => contributions } });
        const result = new QaapRawWebSocketUpgradeGate();
        Object.assign(result, { validator });
        return result;
    }

    async function startTaskStream(upgradeGate: unknown): Promise<number> {
        const endpoint = Object.create(QaapAgentTaskEndpoint.prototype) as QaapAgentTaskEndpoint;
        Object.assign(endpoint, {
            auth: skipAuth,
            upgradeGate,
            runner: {
                bindHelperApiUrl: () => undefined,
                listAllGroupedByCwd: () => [],
                isAgentConfigured: () => true,
                isQaiqInstalled: () => false,
                listAgents: () => [],
                defaultAgent: () => 'pi',
                onDidChangeTask: () => ({ dispose: () => undefined }),
            },
        });
        const server = http.createServer();
        servers.push(server);
        endpoint.onStart(server);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        return (server.address() as AddressInfo).port;
    }

    async function startConversationStream(upgradeGate: unknown): Promise<number> {
        const endpoint = Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint;
        Object.assign(endpoint, { auth: { authenticate: () => ({ kind: 'unauthorized' }) }, upgradeGate });
        const server = http.createServer();
        servers.push(server);
        endpoint.onStart(server);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        return (server.address() as AddressInfo).port;
    }

    /** What a client of the stream gets: `refused` with the status the upgrade was answered with, or `open` with the first message the endpoint sent. */
    function connect(port: number, path: string, headers: Record<string, string> = {}): Promise<{ result: 'refused' | 'open'; status?: number; first?: unknown }> {
        return new Promise(resolve => {
            const ws = new WsClient(`ws://127.0.0.1:${port}${path}`, { headers });
            let opened = false;
            ws.once('unexpected-response', (_request, response) => { response.resume(); resolve({ result: 'refused', status: response.statusCode }); });
            ws.once('error', () => { if (!opened) { resolve({ result: 'refused' }); } });
            ws.once('open', () => { opened = true; });
            ws.once('message', data => { ws.close(); resolve({ result: 'open', first: JSON.parse(String(data)) }); });
            ws.once('close', () => { if (opened) { resolve({ result: 'open' }); } });
        });
    }

    describe(QAAP_AGENT_TASK_API_PATH + '/ws', () => {

        it('control: with no validator in front (as it was) a caller with no credentials at all gets the snapshot of every task', async () => {
            const port = await startTaskStream({ admit: async () => true });
            const outcome = await connect(port, `${QAAP_AGENT_TASK_API_PATH}/ws`);
            expect(outcome.result).to.equal('open');
            expect((outcome.first as { type: string }).type).to.equal('snapshot');
        });

        it('refuses a caller without the connection cookie with 403, before the endpoint sends anything', async () => {
            const port = await startTaskStream(gate([connectionCookie]));
            expect(await connect(port, `${QAAP_AGENT_TASK_API_PATH}/ws`)).to.deep.equal({ result: 'refused', status: 403 });
        });

        it('serves the window that has the cookie', async () => {
            const port = await startTaskStream(gate([connectionCookie]));
            const outcome = await connect(port, `${QAAP_AGENT_TASK_API_PATH}/ws`, { cookie: 'qaap-remote-1234=token' });
            expect((outcome.first as { type: string }).type).to.equal('snapshot');
        });
    });

    describe(QAAP_AGENT_CONVERSATION_WS_PATH, () => {

        it('refuses a caller without the connection cookie with 403', async () => {
            const port = await startConversationStream(gate([connectionCookie]));
            expect(await connect(port, QAAP_AGENT_CONVERSATION_WS_PATH)).to.deep.equal({ result: 'refused', status: 403 });
        });

        it('reaches the endpoint with the cookie (the endpoint then applies its own authentication)', async () => {
            const port = await startConversationStream(gate([connectionCookie]));
            expect((await connect(port, QAAP_AGENT_CONVERSATION_WS_PATH, { cookie: 'qaap-remote-1234=token' })).result).to.equal('open');
        });

        it('treats a `..` detour like the path it resolves to', async () => {
            const port = await startConversationStream(gate([connectionCookie]));
            expect((await connect(port, `/socket.io/..${QAAP_AGENT_CONVERSATION_WS_PATH}`)).result).to.equal('refused');
        });
    });
});
