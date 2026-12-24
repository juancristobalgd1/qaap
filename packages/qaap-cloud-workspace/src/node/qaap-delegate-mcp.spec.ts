// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The delegation MCP shim (`resources/qaap-delegate-mcp.mjs`), spawned as a child process against a fake
 * Qaaq backend (node:http on 127.0.0.1, port 0). The drift guard compares the constants the dependency-free
 * shim duplicates with the protocol module.
 */

import { expect } from 'chai';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import * as protocol from '../common/qaap-agent-delegation-protocol';
import * as automationsProtocol from '@theia/qaap-shared-core/lib/common/qaap-agent-automations-protocol';
import * as threadsProtocol from '@theia/qaap-shared-core/lib/common/qaap-agent-threads-protocol';
import * as previewProtocol from '@theia/qaap-shared-core/lib/common/qaap-agent-preview-protocol';
import * as officeProtocol from '@theia/qaap-shared-core/lib/common/qaap-agent-office-protocol';
import * as secretProtocol from '@theia/qaap-shared-core/lib/common/qaap-agent-secret-protocol';
import * as deviceProtocol from '@theia/qaap-devices/lib/common/qaap-device-protocol';
import * as terminalProtocol from '@theia/qaap-shared-core/lib/common/qaap-agent-terminal-protocol';
import * as userProtocol from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { importQaapDelegateShim, startQaapDelegateShim, type QaapShimMessage } from './test/qaap-delegate-mcp-client';

const TOKEN = 'test-token-do-not-log-0123';

interface ReceivedRequest {
    readonly method?: string;
    readonly url?: string;
    readonly headers: http.IncomingHttpHeaders;
    readonly body: unknown;
    readonly res: http.ServerResponse;
}
type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const respondJson = (status: number, payload: unknown): Handler => (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
};

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

describe('qaap-delegate-mcp drift guard', () => {

    it('duplicated constants equal the protocol', async () => {
        const shim = await importQaapDelegateShim();
        expect({ ...(shim.DELEGATION_TOOLS as object) }).to.deep.equal({ ...protocol.QAAP_AGENT_DELEGATION_TOOLS });
        expect({ ...(shim.DELEGATION_ROUTES as object) }).to.deep.equal({ ...protocol.QAAP_AGENT_DELEGATION_ROUTES });
        expect(shim.DELEGATION_API_PATH).to.equal(protocol.QAAP_AGENT_DELEGATION_API_PATH);
        expect(shim.DELEGATION_TOKEN_HEADER).to.equal(protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER);
        expect(shim.DELEGATION_URL_ENV).to.equal(protocol.QAAP_AGENT_DELEGATION_URL_ENV);
        expect(shim.DELEGATION_TOKEN_ENV).to.equal(protocol.QAAP_AGENT_DELEGATION_TOKEN_ENV);
        expect(shim.DELEGATION_TOKEN_FILE_ENV).to.equal(protocol.QAAP_AGENT_DELEGATION_TOKEN_FILE_ENV);
        expect(shim.DELEGATION_SERVER_NAME).to.equal(protocol.QAAP_AGENT_DELEGATION_MCP_SERVER_NAME);
        expect(shim.DELEGATION_WAIT_MAX_SEC).to.equal(protocol.QAAP_AGENT_DELEGATION_WAIT_MAX_SEC);
        expect(shim.DELEGATION_HEARTBEAT_SEC).to.equal(protocol.QAAP_AGENT_DELEGATION_HEARTBEAT_SEC);
        expect(typeof shim.createQaapDelegateServer, 'importing must not start the stdio loop').to.equal('function');
    });

    it('duplicated preview constants equal the preview protocol', async () => {
        const shim = await importQaapDelegateShim();
        expect({ ...(shim.PREVIEW_TOOLS as object) }).to.deep.equal({ ...previewProtocol.QAAP_AGENT_PREVIEW_TOOLS });
        expect({ ...(shim.PREVIEW_LIFECYCLE_TOOLS as object) }).to.deep.equal({ ...previewProtocol.QAAP_AGENT_PREVIEW_LIFECYCLE_TOOLS });
        expect({ ...(shim.PREVIEW_ROUTES as object) }).to.deep.equal({ ...previewProtocol.QAAP_AGENT_PREVIEW_ROUTES });
        expect(shim.PREVIEW_API_PATH).to.equal(previewProtocol.QAAP_AGENT_PREVIEW_API_PATH);
        expect(shim.TOOLSETS_ENV).to.equal(previewProtocol.QAAP_AGENT_MCP_TOOLSETS_ENV);
        expect(shim.PREVIEW_START_MAX_SEC).to.equal(previewProtocol.QAAP_PREVIEW_START_MAX_TIMEOUT_SEC);
        expect(shim.PREVIEW_STATUS_MAX_SEC).to.equal(previewProtocol.QAAP_PREVIEW_STATUS_MAX_WAIT_SEC);
    });

    it('duplicated automations constants equal the automations protocol', async () => {
        const shim = await importQaapDelegateShim();
        expect({ ...(shim.AUTOMATIONS_TOOLS as object) }).to.deep.equal({ ...automationsProtocol.QAAP_AGENT_AUTOMATIONS_TOOLS });
        expect({ ...(shim.AUTOMATIONS_ROUTES as object) }).to.deep.equal({ ...automationsProtocol.QAAP_AGENT_AUTOMATIONS_ROUTES });
        expect(shim.AUTOMATIONS_API_PATH).to.equal(automationsProtocol.QAAP_AGENT_AUTOMATIONS_API_PATH);
    });

    it('duplicated threads constants equal the threads protocol', async () => {
        const shim = await importQaapDelegateShim();
        expect({ ...(shim.THREADS_TOOLS as object) }).to.deep.equal({ ...threadsProtocol.QAAP_AGENT_THREADS_TOOLS });
        expect({ ...(shim.THREADS_ROUTES as object) }).to.deep.equal({ ...threadsProtocol.QAAP_AGENT_THREADS_ROUTES });
        expect(shim.THREADS_API_PATH).to.equal(threadsProtocol.QAAP_AGENT_THREADS_API_PATH);
    });

    it('duplicated terminal constants equal the terminal protocol', async () => {
        const shim = await importQaapDelegateShim();
        expect({ ...(shim.TERMINAL_TOOLS as object) }).to.deep.equal({ ...terminalProtocol.QAAP_AGENT_TERMINAL_TOOLS });
        expect({ ...(shim.TERMINAL_ROUTES as object) }).to.deep.equal({ ...terminalProtocol.QAAP_AGENT_TERMINAL_ROUTES });
        expect(shim.TERMINAL_API_PATH).to.equal(terminalProtocol.QAAP_AGENT_TERMINAL_API_PATH);
    });

    it('duplicated office constants equal the office protocol', async () => {
        const shim = await importQaapDelegateShim();
        expect({ ...(shim.OFFICE_TOOLS as object) }).to.deep.equal({ ...officeProtocol.QAAP_AGENT_OFFICE_TOOLS });
        expect({ ...(shim.OFFICE_ROUTES as object) }).to.deep.equal({ ...officeProtocol.QAAP_AGENT_OFFICE_ROUTES });
        expect(shim.OFFICE_API_PATH).to.equal(officeProtocol.QAAP_AGENT_OFFICE_API_PATH);
    });
});

describe('qaap-delegate-mcp user MCP drift guard', () => {

    it('duplicated user MCP constants equal the user MCP protocol', async () => {
        const shim = await importQaapDelegateShim();
        expect(shim.USER_MCP_API_PATH).to.equal(userProtocol.QAAP_AGENT_USER_MCP_API_PATH);
        expect({ ...(shim.USER_MCP_ROUTES as object) }).to.deep.equal({ ...userProtocol.QAAP_AGENT_USER_MCP_ROUTES });
        expect((shim.USER_MCP_NAME_PATTERN as RegExp).source).to.equal(userProtocol.QAAP_USER_MCP_EXPOSED_NAME_PATTERN.source);
        expect(shim.USER_MCP_NAME_MAX).to.equal(userProtocol.QAAP_USER_MCP_EXPOSED_NAME_MAX);
        expect(shim.USER_MCP_CALL_MAX_SEC).to.equal(userProtocol.QAAP_USER_MCP_ASK_TTL_SEC + userProtocol.QAAP_USER_MCP_CALL_TIMEOUT_MS / 1000);
    });
});

describe('qaap-delegate-mcp device drift guard', () => {

    it('duplicated device constants equal the device protocol', async () => {
        const shim = await importQaapDelegateShim();
        expect(shim.DEVICE_API_PATH).to.equal(deviceProtocol.QAAP_AGENT_DEVICE_API_PATH);
        expect({ ...(shim.DEVICE_ROUTES as object) }).to.deep.equal({ ...deviceProtocol.QAAP_AGENT_DEVICE_ROUTES });
        expect({ ...(shim.DEVICE_TOOLS as object) }).to.deep.equal(Object.fromEntries(
            Object.entries(deviceProtocol.QAAP_DEVICE_TOOL_NAMES).map(([operation, tool]) => [tool, operation])
        ));
        expect(shim.DEVICE_OPEN_HTTP_TIMEOUT_MS).to.equal(deviceProtocol.QAAP_DEVICE_OPEN_HTTP_TIMEOUT_MS);
        expect(shim.DEVICE_RUN_MAX_TIMEOUT_MS).to.equal(deviceProtocol.QAAP_DEVICE_RUN_MAX_TIMEOUT_MS);
        expect(shim.DEVICE_FLOW_HTTP_TIMEOUT_MS).to.equal(deviceProtocol.QAAP_DEVICE_FLOW_HTTP_TIMEOUT_MS);
    });
});

describe('qaap-delegate-mcp secret drift guard', () => {

    it('duplicated secret constants equal the secret protocol', async () => {
        const shim = await importQaapDelegateShim();
        expect(shim.SECRET_API_PATH).to.equal(secretProtocol.QAAP_AGENT_SECRET_API_PATH);
        // The shim calls only `request`; `consume` belongs to the CLI.
        expect({ ...(shim.SECRET_ROUTES as object) }).to.deep.equal({ request: secretProtocol.QAAP_AGENT_SECRET_ROUTES.request });
        expect({ ...(shim.SECRET_TOOLS as object) }).to.deep.equal({ [secretProtocol.QAAP_AGENT_SECRET_TOOL]: 'request' });
        expect(shim.SECRET_MAX_TIMEOUT_SEC).to.equal(secretProtocol.QAAP_SECRET_MAX_TIMEOUT_SEC);
    });
});

describe('qaap-delegate-mcp over stdio', function (): void {
    this.timeout(15_000);
    let backend: http.Server;
    let handler: Handler = respondJson(500, {});
    let received: ReceivedRequest[];
    let baseUrl: string;

    before(async () => {
        received = [];
        backend = http.createServer((req, res) => {
            let body = '';
            req.setEncoding('utf8');
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
                received.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined, res });
                handler(req, res);
            });
        });
        await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    });

    after(async () => {
        backend.closeAllConnections();
        await new Promise(resolve => backend.close(resolve));
    });

    const configuredEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
        [protocol.QAAP_AGENT_DELEGATION_URL_ENV]: baseUrl,
        [protocol.QAAP_AGENT_DELEGATION_TOKEN_ENV]: TOKEN,
        ...extra,
    });
    const progressOf = (messages: QaapShimMessage[]): QaapShimMessage[] => messages.filter(message => message.method === 'notifications/progress');

    it('initialize echoes a supported protocol version and falls back for an unknown one', async () => {
        const shim = startQaapDelegateShim({});
        try {
            const supported = await shim.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
            expect(supported.result.protocolVersion).to.equal('2025-03-26');
            expect(supported.result.capabilities).to.deep.equal({ tools: {} });
            expect(supported.result.serverInfo.name).to.equal('qaaq');
            expect((await shim.request('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion).to.equal('2025-06-18');
            expect((await shim.request('ping')).result).to.deep.equal({});
            expect((await shim.request('resources/list')).error.code).to.equal(-32601);
            shim.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            const count = shim.messages.length;
            await shim.request('ping');
            expect(shim.messages.length, 'a notification gets no reply').to.equal(count + 1);
        } finally {
            await shim.close();
        }
    });

    it('tools/list returns exactly the protocol tools with strict schemas', async () => {
        const shim = startQaapDelegateShim({});
        try {
            const tools = (await shim.request('tools/list')).result.tools as QaapShimMessage[];
            expect(tools.map(tool => tool.name).sort()).to.deep.equal(Object.keys(protocol.QAAP_AGENT_DELEGATION_TOOLS).sort());
            for (const tool of tools) {
                expect(tool.description.length, `${tool.name} needs a description`).to.be.greaterThan(80);
                expect(tool.inputSchema.type).to.equal('object');
                expect(tool.inputSchema.additionalProperties).to.equal(false);
            }
            const byName = Object.fromEntries(tools.map(tool => [tool.name, tool]));
            expect(byName.qaaq_delegate.inputSchema.required).to.deep.equal(['prompt']);
            expect(byName.qaaq_delegate.inputSchema.properties.isolation.enum).to.deep.equal(['worktree', 'readonly']);
            expect(byName.qaaq_task_wait.inputSchema.properties.mode.enum).to.deep.equal(['any', 'all']);
            expect(byName.qaaq_task_cancel.inputSchema.required).to.deep.equal(['childId']);
            expect(byName.qaaq_task_send.inputSchema.required).to.deep.equal(['childId', 'prompt']);
            expect(byName.qaaq_task_send.inputSchema.properties.prompt.maxLength).to.equal(20000);
            expect(byName.qaaq_child_apply.inputSchema.properties.mode.enum).to.deep.equal(['apply', 'merge', 'discard']);
            expect(byName.qaaq_task_status.inputSchema.required).to.equal(undefined);
        } finally {
            await shim.close();
        }
    });

    it('forwards each tool to its route with the token header and JSON body', async () => {
        const shim = startQaapDelegateShim(configuredEnv());
        const cases: [string, Record<string, unknown>, string, unknown][] = [
            ['qaaq_delegate', { prompt: 'Explore the parser', isolation: 'readonly' }, '/delegate', { child: { childId: 'c1', state: 'queued' } }],
            ['qaaq_task_wait', { childIds: ['c1'], mode: 'all', timeoutSec: 1 }, '/wait', { finished: [], pending: [], timedOut: true, totals: {} }],
            ['qaaq_task_status', {}, '/status', { children: [], totals: {} }],
            ['qaaq_task_send', { childId: 'c1', prompt: 'Also cover the empty input' }, '/send', { child: { childId: 'c1', state: 'running' } }],
            ['qaaq_task_cancel', { childId: 'c1' }, '/cancel', { child: { childId: 'c1', state: 'cancelled' } }],
            ['qaaq_child_apply', { childId: 'c1' }, '/child-apply', { ok: true, mode: 'apply', files: ['a.ts'], conflicts: [] }],
            ['qaaq_child_apply', { childId: 'c1', mode: 'discard' }, '/child-apply', { ok: true, mode: 'discard', files: [], conflicts: [] }],
            ['qaaq_list_agents', {}, '/list-agents', { agents: [{ agent: 'codex', selectable: true, models: [] }] }],
        ];
        try {
            for (const [name, args, route, payload] of cases) {
                handler = respondJson(200, payload);
                const count = received.length;
                const reply = await shim.request('tools/call', { name, arguments: args });
                expect(reply.result.isError, `${name} must not be an error`).to.equal(undefined);
                expect(reply.result.content[0].type).to.equal('text');
                expect(JSON.parse(reply.result.content[0].text)).to.deep.equal(payload);
                expect(received.length).to.equal(count + 1);
                const request = received[received.length - 1];
                expect(request.method).to.equal('POST');
                expect(request.url).to.equal(`${protocol.QAAP_AGENT_DELEGATION_API_PATH}${route}`);
                expect(request.headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(TOKEN);
                expect(request.headers['content-type']).to.match(/application\/json/);
                expect(request.body).to.deep.equal(args);
            }
        } finally {
            await shim.close();
        }
    });

    it('lists only the toolsets in QAAP_AGENT_MCP_TOOLSETS (delegate by default)', async () => {
        const names = async (env: Record<string, string>): Promise<string[]> => {
            const shim = startQaapDelegateShim(env);
            try {
                return ((await shim.request('tools/list')).result.tools as QaapShimMessage[]).map(tool => tool.name).sort();
            } finally {
                await shim.close();
            }
        };
        const delegate = Object.keys(protocol.QAAP_AGENT_DELEGATION_TOOLS).sort();
        const previewDive = Object.keys(previewProtocol.QAAP_AGENT_PREVIEW_TOOLS).sort();
        const preview = previewDive.filter(tool => tool !== 'preview_flow');
        const automations = Object.keys(automationsProtocol.QAAP_AGENT_AUTOMATIONS_TOOLS).sort();
        expect(await names({})).to.deep.equal(delegate);
        expect(await names({ QAAP_AGENT_MCP_TOOLSETS: 'preview' })).to.deep.equal(preview);
        expect(await names({ QAAP_AGENT_MCP_TOOLSETS: 'preview-dive' })).to.deep.equal(previewDive);
        expect(await names({ QAAP_AGENT_MCP_TOOLSETS: 'automations' })).to.deep.equal(automations);
        expect(await names({ QAAP_AGENT_MCP_TOOLSETS: 'delegate,preview,automations' })).to.deep.equal([...delegate, ...preview, ...automations].sort());
    });

    it('forwards automations tools to the automations routes and refuses unlisted tools', async () => {
        const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'automations' }));
        try {
            for (const [op, route] of Object.entries(automationsProtocol.QAAP_AGENT_AUTOMATIONS_ROUTES)) {
                handler = respondJson(200, { ok: true });
                const tool = Object.keys(automationsProtocol.QAAP_AGENT_AUTOMATIONS_TOOLS)
                    .find(candidate => automationsProtocol.QAAP_AGENT_AUTOMATIONS_TOOLS[candidate] === op)!;
                const reply = await shim.request('tools/call', { name: tool, arguments: {} });
                expect(reply.result.isError, tool).to.equal(undefined);
                const request = received[received.length - 1];
                expect(request.url).to.equal(`${automationsProtocol.QAAP_AGENT_AUTOMATIONS_API_PATH}${route}`);
                expect(request.headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(TOKEN);
            }
            expect((await shim.request('tools/call', { name: 'preview_start', arguments: {} })).error.code).to.equal(-32602);
        } finally {
            await shim.close();
        }
    });

    it('lists the threads tools with strict schemas and forwards them to their routes, only when the toolset is on', async () => {
        const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'threads' }));
        try {
            const listed = (await shim.request('tools/list', {})).result.tools as Array<{ name: string; inputSchema: { additionalProperties: boolean } }>;
            expect(listed.map(tool => tool.name).sort()).to.deep.equal(Object.keys(threadsProtocol.QAAP_AGENT_THREADS_TOOLS).sort());
            expect(listed.every(tool => tool.inputSchema.additionalProperties === false)).to.equal(true);
            for (const [tool, operation] of Object.entries(threadsProtocol.QAAP_AGENT_THREADS_TOOLS)) {
                handler = respondJson(200, { ok: true });
                expect((await shim.request('tools/call', { name: tool, arguments: {} })).result.isError, tool).to.equal(undefined);
                expect(received[received.length - 1].url).to.equal(`${threadsProtocol.QAAP_AGENT_THREADS_API_PATH}${threadsProtocol.QAAP_AGENT_THREADS_ROUTES[operation]}`);
            }
            expect((await shim.request('tools/call', { name: 'qaaq_delegate', arguments: {} })).error.code).to.equal(-32602);
        } finally {
            await shim.close();
        }
    });

    it('forwards preview tools to the preview routes, refuses tools of an unlisted toolset, and returns screenshots as images', async () => {
        const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'preview-dive' }));
        try {
            for (const [name, route] of Object.entries(previewProtocol.QAAP_AGENT_PREVIEW_ROUTES)) {
                handler = respondJson(200, { status: 'ready' });
                const tool = Object.keys(previewProtocol.QAAP_AGENT_PREVIEW_TOOLS).find(candidate => previewProtocol.QAAP_AGENT_PREVIEW_TOOLS[candidate] === name)!;
                const reply = await shim.request('tools/call', { name: tool, arguments: {} });
                expect(reply.result.isError, tool).to.equal(undefined);
                const request = received[received.length - 1];
                expect(request.url).to.equal(`${previewProtocol.QAAP_AGENT_PREVIEW_API_PATH}${route}`);
                expect(request.headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(TOKEN);
            }
            handler = respondJson(200, { url: 'http://x/', text: 'Hello', image: { data: 'iVBORw0KGgo=', mimeType: 'image/png' } });
            const snapshot = await shim.request('tools/call', { name: 'preview_snapshot', arguments: { screenshot: true } });
            expect(snapshot.result.content[0].type).to.equal('text');
            expect(JSON.parse(snapshot.result.content[0].text)).to.deep.equal({ url: 'http://x/', text: 'Hello' });
            expect(snapshot.result.content[1]).to.deep.equal({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
            expect((await shim.request('tools/call', { name: 'qaaq_delegate', arguments: { prompt: 'x' } })).error.code).to.equal(-32602);
        } finally {
            await shim.close();
        }
    });

    it('offers exact width and height next to every preview viewport preset and forwards them to the backend', async () => {
        const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'preview-dive' }));
        try {
            const tools = (await shim.request('tools/list')).result.tools as QaapShimMessage[];
            const withViewport = tools.filter(tool => tool.inputSchema.properties?.viewport);
            expect(withViewport.map(tool => tool.name).sort())
                .to.deep.equal(['preview_flow', 'preview_interact', 'preview_navigate', 'preview_snapshot']);
            for (const tool of withViewport) {
                const { width, height } = tool.inputSchema.properties;
                expect(width, tool.name).to.include({
                    type: 'integer', minimum: previewProtocol.QAAP_PREVIEW_VIEWPORT_MIN_WIDTH, maximum: previewProtocol.QAAP_PREVIEW_VIEWPORT_MAX_WIDTH,
                });
                expect(height, tool.name).to.include({
                    type: 'integer', minimum: previewProtocol.QAAP_PREVIEW_VIEWPORT_MIN_HEIGHT, maximum: previewProtocol.QAAP_PREVIEW_VIEWPORT_MAX_HEIGHT,
                });
                expect(width.description, tool.name).to.match(/exact width/i);
            }
            const snapshotTool = tools.find(tool => tool.name === 'preview_snapshot')!;
            expect(snapshotTool.description).to.contain('width and height');

            for (const name of ['preview_snapshot', 'preview_navigate', 'preview_interact', 'preview_flow']) {
                handler = respondJson(200, { url: 'http://x/', text: 'ok' });
                const args: Record<string, unknown> = { width: 516, height: 601 };
                if (name === 'preview_interact') {
                    args.action = 'wait';
                } else if (name === 'preview_flow') {
                    args.steps = [{ op: 'goto', path: '/' }];
                }
                const reply = await shim.request('tools/call', { name, arguments: args });
                expect(reply.result.isError, name).to.equal(undefined);
                expect(received[received.length - 1].body, name).to.deep.equal(args);
                // The backend accepts what the shim forwards.
                const parse = name === 'preview_snapshot' ? previewProtocol.parseQaapPreviewSnapshotRequest
                    : name === 'preview_navigate' ? previewProtocol.parseQaapPreviewNavigateRequest
                        : name === 'preview_interact' ? previewProtocol.parseQaapPreviewInteractRequest
                            : previewProtocol.parseQaapPreviewFlowRequest;
                const parsed = parse(received[received.length - 1].body);
                expect(parsed.ok && (parsed.value as { width?: number }).width, name).to.equal(516);
            }
        } finally {
            await shim.close();
        }
    });

    it('lists exactly the office tools for the office toolset and forwards them to the office routes', async () => {
        const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'office' }));
        try {
            const listed = (await shim.request('tools/list')).result.tools as Array<{ name: string; inputSchema: { additionalProperties: boolean } }>;
            expect(listed.map(tool => tool.name)).to.have.members(Object.keys(officeProtocol.QAAP_AGENT_OFFICE_TOOLS));
            for (const tool of listed) {
                expect(tool.inputSchema.additionalProperties, tool.name).to.equal(false);
            }
            for (const [op, route] of Object.entries(officeProtocol.QAAP_AGENT_OFFICE_ROUTES)) {
                handler = respondJson(200, { app: 'pdf', truncated: false });
                const tool = Object.keys(officeProtocol.QAAP_AGENT_OFFICE_TOOLS)
                    .find(candidate => officeProtocol.QAAP_AGENT_OFFICE_TOOLS[candidate] === op)!;
                const reply = await shim.request('tools/call', { name: tool, arguments: {} });
                expect(reply.result.isError, tool).to.equal(undefined);
                const request = received[received.length - 1];
                expect(request.url).to.equal(`${officeProtocol.QAAP_AGENT_OFFICE_API_PATH}${route}`);
                expect(request.headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(TOKEN);
            }
            expect((await shim.request('tools/call', { name: 'preview_start', arguments: {} })).error.code).to.equal(-32602);
            expect((await shim.request('tools/call', { name: 'office_open', arguments: { path: 'a.pdf', unknown: 1 } })).error).to.equal(undefined);
        } finally {
            await shim.close();
        }
    });

    it('lists the office tools next to the preview tools when both toolsets are on, and refuses an office tool without the toolset', async () => {
        const names = async (env: Record<string, string>): Promise<string[]> => {
            const shim = startQaapDelegateShim(env);
            try {
                return ((await shim.request('tools/list')).result.tools as QaapShimMessage[]).map(tool => tool.name).sort();
            } finally {
                await shim.close();
            }
        };
        const office = Object.keys(officeProtocol.QAAP_AGENT_OFFICE_TOOLS).sort();
        const preview = Object.keys(previewProtocol.QAAP_AGENT_PREVIEW_TOOLS).filter(tool => tool !== 'preview_flow').sort();
        expect(await names({ QAAP_AGENT_MCP_TOOLSETS: 'preview,office' })).to.deep.equal([...preview, ...office].sort());
        const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'preview' }));
        try {
            expect((await shim.request('tools/call', { name: 'office_state', arguments: {} })).error.code).to.equal(-32602);
        } finally {
            await shim.close();
        }
    });

    it('forwards integrated terminal tools to the terminal routes and refuses unlisted toolsets', async () => {
        const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'terminal' }));
        try {
            const listed = (await shim.request('tools/list')).result.tools as Array<{ name: string }>;
            expect(listed.map(tool => tool.name)).to.have.members(Object.keys(terminalProtocol.QAAP_AGENT_TERMINAL_TOOLS));
            for (const [op, route] of Object.entries(terminalProtocol.QAAP_AGENT_TERMINAL_ROUTES)) {
                handler = respondJson(200, { ok: true });
                const tool = Object.keys(terminalProtocol.QAAP_AGENT_TERMINAL_TOOLS)
                    .find(candidate => terminalProtocol.QAAP_AGENT_TERMINAL_TOOLS[candidate] === op)!;
                const reply = await shim.request('tools/call', { name: tool, arguments: {} });
                expect(reply.result.isError, tool).to.equal(undefined);
                const request = received[received.length - 1];
                expect(request.url).to.equal(`${terminalProtocol.QAAP_AGENT_TERMINAL_API_PATH}${route}`);
                expect(request.headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(TOKEN);
            }
            expect((await shim.request('tools/call', { name: 'preview_start', arguments: {} })).error.code).to.equal(-32602);
        } finally {
            await shim.close();
        }
    });

    describe('device toolset', () => {
        const DEVICE_TOOL_NAMES = ['device_flow', 'device_find', 'device_list', 'device_open', 'device_run', 'device_screenshot', 'device_close'];

        it('lists the seven device tools, flow and find first, only when the device toolset is granted', async () => {
            const names = async (env: Record<string, string>): Promise<string[]> => {
                const shim = startQaapDelegateShim(env);
                try {
                    return ((await shim.request('tools/list')).result.tools as QaapShimMessage[]).map(tool => tool.name);
                } finally {
                    await shim.close();
                }
            };
            expect(await names({ QAAP_AGENT_MCP_TOOLSETS: 'terminal' })).to.not.include('device_run');
            const listed = await names({ QAAP_AGENT_MCP_TOOLSETS: 'device' });
            expect(listed).to.deep.equal(DEVICE_TOOL_NAMES);
        });

        it('forwards device_run to the run route with the token header, and answers its output as text', async () => {
            handler = respondJson(200, { exitCode: 0, stdout: 'Launched com.example.app', stderr: '', truncated: false });
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'device' }));
            try {
                const count = received.length;
                const args = ['open', 'com.example.app', '--foreground'];
                const reply = await shim.request('tools/call', { name: 'device_run', arguments: { args, timeoutMs: 5000 } });
                expect(reply.result.isError).to.equal(undefined);
                expect(reply.result.content[0].text).to.equal('exit code: 0\nLaunched com.example.app');
                expect(received.length).to.equal(count + 1);
                const request = received[received.length - 1];
                expect(request.method).to.equal('POST');
                expect(request.url).to.equal(`${deviceProtocol.QAAP_AGENT_DEVICE_API_PATH}${deviceProtocol.QAAP_AGENT_DEVICE_ROUTES.run}`);
                expect(request.headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(TOKEN);
                expect(request.body).to.deep.equal({ args, timeoutMs: 5000 });
            } finally {
                await shim.close();
            }
        });

        it('answers a non-zero exit as a tool error with its stderr', async () => {
            handler = respondJson(200, { exitCode: 1, stdout: '', stderr: 'no such element', truncated: false });
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'device' }));
            try {
                const reply = await shim.request('tools/call', { name: 'device_run', arguments: { args: ['press', '@e9'] } });
                expect(reply.result.isError).to.equal(true);
                expect(reply.result.content[0].text).to.equal('exit code: 1\nstderr:\nno such element');
            } finally {
                await shim.close();
            }
        });

        it('refuses a device_run timeout above 300 s without calling the device service', async () => {
            handler = respondJson(200, { exitCode: 0, stdout: '', stderr: '', truncated: false });
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'device' }));
            try {
                const count = received.length;
                const reply = await shim.request('tools/call', { name: 'device_run', arguments: { args: ['snapshot'], timeoutMs: 300_001 } });
                expect(reply.result.isError).to.equal(true);
                expect(reply.result.content[0].text).to.contain('300000');
                expect(received.length).to.equal(count);
            } finally {
                await shim.close();
            }
        });

        it('answers device_screenshot as the device id text plus the image as MCP image content', async () => {
            handler = respondJson(200, { deviceId: 'UDID-1', image: { data: 'iVBORw0KGgo=', mimeType: 'image/png' } });
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'device' }));
            try {
                const reply = await shim.request('tools/call', { name: 'device_screenshot', arguments: {} });
                expect(JSON.parse(reply.result.content[0].text)).to.deep.equal({ deviceId: 'UDID-1' });
                expect(reply.result.content[1]).to.deep.equal({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
            } finally {
                await shim.close();
            }
        });

        it('publishes device_flow with a strict step schema of 1 to 30 steps', async () => {
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'device' }));
            try {
                interface FlowSchema {
                    additionalProperties: boolean;
                    required: string[];
                    properties: {
                        steps: { minItems: number; maxItems: number; items: { additionalProperties: boolean; required: string[]; properties: Record<string, unknown> } };
                    };
                }
                const tools = (await shim.request('tools/list')).result.tools as { name: string; inputSchema: FlowSchema }[];
                const flow = tools.find(tool => tool.name === 'device_flow')!;
                const steps = flow.inputSchema.properties.steps;
                expect(flow.inputSchema.additionalProperties).to.equal(false);
                expect(flow.inputSchema.required).to.deep.equal(['steps']);
                expect(Object.keys(flow.inputSchema.properties)).to.include.members(['hostId', 'deviceId', 'platform', 'steps', 'includeTree', 'screenshot']);
                expect(steps.minItems).to.equal(1);
                expect(steps.maxItems).to.equal(30);
                expect(steps.items.additionalProperties).to.equal(false);
                expect(steps.items.required).to.deep.equal(['op']);
                expect(Object.keys(steps.items.properties)).to.include.members(['op', 'target', 'selector', 'app', 'url', 'x', 'waitMs', 'timeoutMs']);
                const shimModule = await importQaapDelegateShim() as unknown as { findSchemaProblem: (schema: unknown, value: unknown) => string | undefined };
                expect(shimModule.findSchemaProblem(steps.items, { op: 'openUrl', url: 'myapp://checkout?id=1' })).to.equal(undefined);
                expect(shimModule.findSchemaProblem(steps.items, { op: 'openUrl', url: 'bad url' })).to.contain('does not match');
            } finally {
                await shim.close();
            }
        });

        it('lets device_flow fill take an empty text, which clears the field', async () => {
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'device' }));
            try {
                const tools = (await shim.request('tools/list')).result.tools as { name: string; inputSchema: { properties: { steps: { items: { properties: Record<string, { minLength?: number }> } } } } }[];
                const stepSchema = tools.find(tool => tool.name === 'device_flow')!.inputSchema.properties.steps.items;
                expect(stepSchema.properties.text.minLength).to.equal(undefined);
                const shimModule = await importQaapDelegateShim() as unknown as { findSchemaProblem: (schema: unknown, value: unknown) => string | undefined };
                expect(shimModule.findSchemaProblem(stepSchema, { op: 'fill', target: 'Name', text: '' })).to.equal(undefined);
                expect(shimModule.findSchemaProblem(stepSchema, { op: 'type', text: 'x'.repeat(2001) })).to.contain('longer than');
            } finally {
                await shim.close();
            }
        });

        it('forwards device_flow to the flow route and answers the result as compact text', async () => {
            handler = respondJson(200, {
                ok: true,
                completedSteps: 2,
                totalSteps: 2,
                durationMs: 3700,
                app: 'Settings',
                steps: [
                    { index: 0, op: 'open', ok: true, ms: 1200, detail: 'Opened Settings' },
                    { index: 1, op: 'tap', ok: true, ms: 1700, detail: 'Tapped label=General (201, 424)' },
                ],
                tree: ['@e7 [cell] "Versión de iOS, 26.2"'],
                treeTruncated: false,
                note: 'runner warm-up',
            });
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'device' }));
            try {
                const count = received.length;
                const steps = [{ op: 'open', app: 'Settings' }, { op: 'tap', target: 'General' }];
                const reply = await shim.request('tools/call', { name: 'device_flow', arguments: { steps, includeTree: true } });
                expect(reply.result.isError).to.equal(undefined);
                expect(reply.result.content).to.have.length(1);
                expect(reply.result.content[0].text).to.equal([
                    'device_flow ok 2/2 in 3.7s — Settings',
                    '1 open ✓ 1.2s Opened Settings',
                    '2 tap ✓ 1.7s Tapped label=General (201, 424)',
                    'Screen:',
                    '  @e7 [cell] "Versión de iOS, 26.2"',
                    'note: runner warm-up',
                ].join('\n'));
                expect(received.length).to.equal(count + 1);
                const request = received[received.length - 1];
                expect(request.url).to.equal(`${deviceProtocol.QAAP_AGENT_DEVICE_API_PATH}${deviceProtocol.QAAP_AGENT_DEVICE_ROUTES.flow}`);
                expect(request.headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(TOKEN);
                expect(request.body).to.deep.equal({ steps, includeTree: true });
            } finally {
                await shim.close();
            }
        });

        it('answers a failed device_flow as a normal result (like preview_flow) with the failing step and its screenshot', async () => {
            handler = respondJson(200, {
                ok: false,
                completedSteps: 1,
                totalSteps: 2,
                durationMs: 4100,
                steps: [
                    { index: 0, op: 'open', ok: true, ms: 900, detail: 'Opened Settings' },
                    { index: 1, op: 'wait', ok: false, ms: 4000, error: 'Timed out waiting for "Save"' },
                ],
                tree: [],
                image: { data: 'iVBORw0KGgo=', mimeType: 'image/jpeg' },
            });
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'device' }));
            try {
                const reply = await shim.request('tools/call', { name: 'device_flow', arguments: { steps: [{ op: 'open', app: 'Settings' }, { op: 'wait', target: 'Save' }] } });
                expect(reply.result.isError).to.equal(undefined);
                expect(reply.result.content[0].text).to.equal([
                    'device_flow failed 1/2 in 4.1s',
                    '1 open ✓ 0.9s Opened Settings',
                    '2 wait ✗ 4.0s Timed out waiting for "Save"',
                ].join('\n'));
                expect(reply.result.content[1]).to.deep.equal({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/jpeg' });
            } finally {
                await shim.close();
            }
        });

        it('forwards device_find to the find route and answers one line per match', async () => {
            handler = respondJson(200, { app: 'Settings', total: 3, lines: ['@e4 [button] "Wi-Fi"', '@e5 [button] "Wi-Fi calling"'] });
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'device' }));
            try {
                const count = received.length;
                const reply = await shim.request('tools/call', { name: 'device_find', arguments: { query: 'Wi-Fi', limit: 2 } });
                expect(reply.result.isError).to.equal(undefined);
                expect(reply.result.content[0].text).to.equal('device_find 3 matches in Settings, showing 2\n@e4 [button] "Wi-Fi"\n@e5 [button] "Wi-Fi calling"');
                expect(received.length).to.equal(count + 1);
                const request = received[received.length - 1];
                expect(request.url).to.equal(`${deviceProtocol.QAAP_AGENT_DEVICE_API_PATH}${deviceProtocol.QAAP_AGENT_DEVICE_ROUTES.find}`);
                expect(request.body).to.deep.equal({ query: 'Wi-Fi', limit: 2 });
            } finally {
                await shim.close();
            }
        });

        it('refuses device tools without the device toolset, and shows a backend error code and message', async () => {
            const refusing = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'terminal' }));
            try {
                expect((await refusing.request('tools/call', { name: 'device_list', arguments: {} })).error.code).to.equal(-32602);
            } finally {
                await refusing.close();
            }
            handler = respondJson(409, { error: { code: 'busy', message: 'The device is busy.' } });
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'device' }));
            try {
                const reply = await shim.request('tools/call', { name: 'device_open', arguments: {} });
                expect(reply.result.isError).to.equal(true);
                expect(reply.result.content[0].text).to.include('The device is busy.');
                expect(reply.result.content[0].text).to.include('busy');
            } finally {
                await shim.close();
            }
        });
    });

    describe('secret toolset', () => {
const REF = 'qsr_0123456789abcdef0123456789abcdef';

        it('lists request_secret only when the secret toolset is granted, with a strict schema', async () => {
            const names = async (env: Record<string, string>): Promise<string[]> => {
                const shim = startQaapDelegateShim(env);
                try {
                    return ((await shim.request('tools/list')).result.tools as QaapShimMessage[]).map(tool => tool.name);
                } finally {
                    await shim.close();
                }
            };
            expect(await names({})).to.not.include(secretProtocol.QAAP_AGENT_SECRET_TOOL);
            expect(await names({ QAAP_AGENT_MCP_TOOLSETS: 'terminal' })).to.not.include(secretProtocol.QAAP_AGENT_SECRET_TOOL);
            const shim = startQaapDelegateShim({ QAAP_AGENT_MCP_TOOLSETS: 'secret' });
            try {
                const tools = (await shim.request('tools/list')).result.tools as QaapShimMessage[];
                expect(tools.map(tool => tool.name)).to.deep.equal([secretProtocol.QAAP_AGENT_SECRET_TOOL]);
                const [tool] = tools;
                expect(tool.description.length).to.be.greaterThan(200);
                expect(tool.inputSchema.required).to.deep.equal(['label', 'reason']);
                expect(tool.inputSchema.additionalProperties).to.equal(false);
                expect(tool.inputSchema.properties.fields.maxItems).to.equal(secretProtocol.QAAP_SECRET_MAX_FIELDS);
                expect(tool.inputSchema.properties.fields.items.additionalProperties).to.equal(false);
                expect(tool.inputSchema.properties.fields.items.required).to.deep.equal(['name', 'label']);
                expect(tool.inputSchema.properties.timeoutSec.minimum).to.equal(secretProtocol.QAAP_SECRET_MIN_TIMEOUT_SEC);
                expect(tool.inputSchema.properties.timeoutSec.maximum).to.equal(secretProtocol.QAAP_SECRET_MAX_TIMEOUT_SEC);
            } finally {
                await shim.close();
            }
        });

        it('lists request_secret in full next to the on-demand catalog, never behind it', async () => {
            const shim = startQaapDelegateShim({ QAAP_AGENT_MCP_TOOLSETS: 'delegate,secret', QAAP_AGENT_MCP_HOT_TOOLSETS: '' });
            try {
                const names = ((await shim.request('tools/list')).result.tools as QaapShimMessage[]).map(tool => tool.name);
                expect(names).to.include(secretProtocol.QAAP_AGENT_SECRET_TOOL);
                expect(names).to.include('qaaq_tools');
                expect(names).to.not.include('qaaq_task_wait');
            } finally {
                await shim.close();
            }
        });

        it('forwards request_secret to the secret request route with the token header and the arguments', async () => {
            const body = { label: 'sudo password', reason: 'Install the package', fields: [{ name: 'password', label: 'Password' }], timeoutSec: 120 };
            handler = respondJson(200, { status: 'provided', secretRefs: { password: REF }, usage: 'use qaaq-secret exec' });
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'secret' }));
            try {
                const count = received.length;
                const reply = await shim.request('tools/call', { name: 'request_secret', arguments: body });
                expect(reply.result.isError).to.equal(undefined);
                expect(JSON.parse(reply.result.content[0].text)).to.deep.equal({ status: 'provided', secretRefs: { password: REF }, usage: 'use qaaq-secret exec' });
                expect(received.length).to.equal(count + 1);
                const request = received[received.length - 1];
                expect(request.method).to.equal('POST');
                expect(request.url).to.equal(`${secretProtocol.QAAP_AGENT_SECRET_API_PATH}${secretProtocol.QAAP_AGENT_SECRET_ROUTES.request}`);
                expect(request.headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(TOKEN);
                expect(request.body).to.deep.equal(body);
            } finally {
                await shim.close();
            }
        });

        it('refuses request_secret without the secret toolset, and answers a backend refusal as a tool error', async () => {
            const refusing = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'terminal' }));
            try {
                expect((await refusing.request('tools/call', { name: 'request_secret', arguments: { label: 'x', reason: 'y' } })).error.code).to.equal(-32602);
            } finally {
                await refusing.close();
            }
            handler = respondJson(409, { error: 'The user cancelled the secret request.', code: 'cancelled' });
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'secret' }));
            try {
                const reply = await shim.request('tools/call', { name: 'request_secret', arguments: { label: 'x', reason: 'y' } });
                expect(reply.result.isError).to.equal(true);
                expect(reply.result.content[0].text).to.include('The user cancelled the secret request.');
                expect(reply.result.content[0].text).to.not.include(REF);
            } finally {
                await shim.close();
            }
        });

        it('waits for the user with a heartbeat that says so, and stops heartbeating when the answer arrives', async () => {
            handler = (req, res) => setTimeout(() => respondJson(200, { status: 'provided', secretRef: REF, usage: 'u' })(req, res), 400);
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'secret', QAAP_DELEGATION_HEARTBEAT_MS: '50' }));
            try {
                const reply = await shim.request('tools/call', { name: 'request_secret', arguments: { label: 'x', reason: 'y' }, _meta: { progressToken: 's-1' } });
                expect(reply.result.isError).to.equal(undefined);
                const progress = progressOf(shim.messages);
                expect(progress.length, `expected several heartbeats, got ${progress.length}`).to.be.at.least(2);
                expect(progress[0].params).to.deep.equal({ progressToken: 's-1', progress: 1, message: 'waiting for the user to enter the secret' });
                const countAtReply = progress.length;
                await sleep(150);
                expect(progressOf(shim.messages).length).to.equal(countAtReply);
            } finally {
                await shim.close();
            }
        });

        it('computes the wait from timeoutSec: 300 s by default, capped at 540 s (the HTTP timeout adds 30 s)', async () => {
            const shim = await importQaapDelegateShim() as unknown as { secretRequestWaitSec(args: unknown): number };
            expect(shim.secretRequestWaitSec({})).to.equal(300);
            expect(shim.secretRequestWaitSec({ timeoutSec: 45 })).to.equal(45);
            expect(shim.secretRequestWaitSec({ timeoutSec: 9999 })).to.equal(secretProtocol.QAAP_SECRET_MAX_TIMEOUT_SEC);
            expect(shim.secretRequestWaitSec({ timeoutSec: 'soon' })).to.equal(300);
        });
    });

    describe('user MCP toolset', () => {
        const userTool = (name: string, description = `[User MCP: Fo] ${name}`): Record<string, unknown> =>
            ({ name, description, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } });
        const userEnv = (extra: Record<string, string> = {}): Record<string, string> => configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'user', ...extra });
        const listed = async (env: Record<string, string>): Promise<Record<string, unknown>[]> => {
            const shim = startQaapDelegateShim(env);
            try {
                return (await shim.request('tools/list')).result.tools as Record<string, unknown>[];
            } finally {
                await shim.close();
            }
        };

        it('lists the backend\'s tools of this turn dynamically, next to the static toolsets', async () => {
            const tools = [userTool('u_fo__ask_fo'), userTool('u_fo__get_fo_reply')];
            handler = respondJson(200, { tools });
            const before = received.length;
            const names = (await listed(userEnv())).map(tool => tool.name);
            expect(names).to.deep.equal(['u_fo__ask_fo', 'u_fo__get_fo_reply']);
            const request = received[received.length - 1];
            expect(received.length).to.equal(before + 1);
            expect(request.method).to.equal('GET');
            expect(request.url).to.equal(`${userProtocol.QAAP_AGENT_USER_MCP_API_PATH}${userProtocol.QAAP_AGENT_USER_MCP_ROUTES.tools}`);
            expect(request.headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(TOKEN);

            // The list follows the backend: the next turn's snapshot is another list, and the static toolsets stay.
            handler = respondJson(200, { tools: [userTool('u_gh__search')] });
            const mixed = (await listed(userEnv({ QAAP_AGENT_MCP_TOOLSETS: 'preview,user' }))).map(tool => tool.name as string);
            expect(mixed).to.include('u_gh__search').and.to.include('preview_start');
            expect(mixed).to.not.include('u_fo__ask_fo');
        });

        it('lists nothing from the backend without the user toolset, and never calls it', async () => {
            handler = respondJson(200, { tools: [userTool('u_fo__ask_fo')] });
            const before = received.length;
            expect((await listed(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'preview' }))).map(tool => tool.name)).to.not.include('u_fo__ask_fo');
            expect(received.length).to.equal(before);
        });

        it('drops whatever the backend lists that is not a well-formed user tool, and survives a failing backend', async () => {
            handler = respondJson(200, {
                tools: [
                    userTool('u_fo__ok'),
                    userTool('preview_start'),                       // a name of another toolset
                    userTool(`u_fo__${'x'.repeat(60)}`),              // too long
                    { name: 'u_fo__nodesc', inputSchema: { type: 'object' } },
                    { name: 'u_fo__noschema', description: 'x' },
                ],
            });
            expect((await listed(userEnv())).map(tool => tool.name)).to.deep.equal(['u_fo__ok']);
            handler = respondJson(500, { error: 'boom' });
            expect(await listed(userEnv())).to.deep.equal([]);
            handler = respondJson(200, 'not an object' as never);
            expect(await listed(userEnv())).to.deep.equal([]);
            expect(await listed({ QAAP_AGENT_MCP_TOOLSETS: 'user' })).to.deep.equal([]);   // not configured
        });

        it('forwards a user tool call to the call route and relays text and image content', async () => {
            const shim = startQaapDelegateShim(userEnv());
            try {
                handler = respondJson(200, { content: [{ type: 'text', text: 'hello' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] });
                const reply = await shim.request('tools/call', { name: 'u_fo__ask_fo', arguments: { q: 'hi' } });
                expect(reply.result.content).to.deep.equal([{ type: 'text', text: 'hello' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }]);
                expect(reply.result.isError).to.equal(undefined);
                const request = received[received.length - 1];
                expect(request.method).to.equal('POST');
                expect(request.url).to.equal(`${userProtocol.QAAP_AGENT_USER_MCP_API_PATH}${userProtocol.QAAP_AGENT_USER_MCP_ROUTES.call}`);
                expect(request.headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(TOKEN);
                expect(request.body).to.deep.equal({ name: 'u_fo__ask_fo', arguments: { q: 'hi' } });

                // A refusal of the backend is a tool result the agent reads, with isError kept.
                handler = respondJson(200, { isError: true, content: [{ type: 'text', text: 'The user rejected this tool call.' }] });
                const refused = await shim.request('tools/call', { name: 'u_fo__ask_fo', arguments: {} });
                expect(refused.result.isError).to.equal(true);
                expect(refused.result.content[0].text).to.contain('rejected');
            } finally {
                await shim.close();
            }
        });

        it('answers a tool the backend does not know with the backend\'s refusal, and an unlisted name with a JSON-RPC error', async () => {
            const shim = startQaapDelegateShim(userEnv());
            try {
                handler = respondJson(200, { isError: true, content: [{ type: 'text', text: 'Unknown tool. Only the tools this turn listed can be called.' }] });
                const unknown = await shim.request('tools/call', { name: 'u_fo__nope', arguments: {} });
                expect(unknown.result.isError).to.equal(true);
                expect(unknown.result.content[0].text).to.contain('Unknown tool');
                handler = respondJson(404, { code: 'not-found', error: 'This turn has no user MCP tools.' });
                const noTurn = await shim.request('tools/call', { name: 'u_fo__ask_fo', arguments: {} });
                expect(noTurn.result.isError).to.equal(true);
                expect(noTurn.result.content[0].text).to.contain('404').and.to.contain('no user MCP tools');

                // Not a user tool name, not another toolset's tool: the static dispatch refuses it.
                const before = received.length;
                for (const name of ['nope', 'u_toolongalias__x', 'U_fo__x', 'u_fo_x', 'qaaq_delegate', 'preview_start']) {
                    expect((await shim.request('tools/call', { name, arguments: {} })).error.code, name).to.equal(-32602);
                }
                expect(received.length, 'no request reaches the backend').to.equal(before);
            } finally {
                await shim.close();
            }
        });

        it('refuses a user tool name when the user toolset is not on, and never sends the token anywhere but the header', async () => {
            const shim = startQaapDelegateShim(configuredEnv({ QAAP_AGENT_MCP_TOOLSETS: 'preview' }));
            try {
                const before = received.length;
                expect((await shim.request('tools/call', { name: 'u_fo__ask_fo', arguments: {} })).error.code).to.equal(-32602);
                expect(received.length).to.equal(before);
            } finally {
                await shim.close();
            }
            handler = respondJson(200, { content: [{ type: 'text', text: 'ok' }] });
            const configured = startQaapDelegateShim(userEnv());
            try {
                await configured.request('tools/call', { name: 'u_fo__ask_fo', arguments: { q: 'x' } });
                expect(JSON.stringify(received[received.length - 1].body)).to.not.contain(TOKEN);
                expect(received[received.length - 1].url).to.not.contain(TOKEN);
            } finally {
                await configured.close();
            }
        });

        it('answers isError when the user tools are not configured', async () => {
            const shim = startQaapDelegateShim({ QAAP_AGENT_MCP_TOOLSETS: 'user' });
            try {
                const reply = await shim.request('tools/call', { name: 'u_fo__ask_fo', arguments: {} });
                expect(reply.result.isError).to.equal(true);
                expect(reply.result.content[0].text).to.contain('not configured');
            } finally {
                await shim.close();
            }
        });
    });

    it('reads the token from QAAP_DELEGATION_TOKEN_FILE when the env holds none, and prefers the env token', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-shim-token-'));
        const file = path.join(dir, 'token');
        fs.writeFileSync(file, `${TOKEN}-from-file\n`, { mode: 0o600 });
        try {
            for (const [env, expected] of [
                [{ [protocol.QAAP_AGENT_DELEGATION_URL_ENV]: baseUrl, [protocol.QAAP_AGENT_DELEGATION_TOKEN_FILE_ENV]: file }, `${TOKEN}-from-file`],
                [configuredEnv({ [protocol.QAAP_AGENT_DELEGATION_TOKEN_FILE_ENV]: file }), TOKEN],
            ] as [Record<string, string>, string][]) {
                const shim = startQaapDelegateShim(env);
                try {
                    handler = respondJson(200, { children: [], totals: {} });
                    const reply = await shim.request('tools/call', { name: 'qaaq_task_status', arguments: {} });
                    expect(reply.result.isError).to.equal(undefined);
                    expect(received[received.length - 1].headers[protocol.QAAP_AGENT_DELEGATION_TOKEN_HEADER]).to.equal(expected);
                } finally {
                    await shim.close();
                }
            }
            const missing = startQaapDelegateShim({ [protocol.QAAP_AGENT_DELEGATION_URL_ENV]: baseUrl, [protocol.QAAP_AGENT_DELEGATION_TOKEN_FILE_ENV]: path.join(dir, 'nope') });
            try {
                const reply = await missing.request('tools/call', { name: 'qaaq_task_status', arguments: {} });
                expect(reply.result.isError).to.equal(true);
            } finally {
                await missing.close();
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('turns an HTTP error into isError with the status and the backend code, and never logs the token', async () => {
        handler = respondJson(403, { error: 'Token lacks the delegate scope.', code: 'forbidden' });
        const shim = startQaapDelegateShim(configuredEnv());
        try {
            const reply = await shim.request('tools/call', { name: 'qaaq_delegate', arguments: { prompt: 'x' } });
            expect(reply.result.isError).to.equal(true);
            expect(reply.result.content[0].text).to.equal('qaaq qaaq_delegate failed (403 forbidden): Token lacks the delegate scope.');
            expect(shim.stderr()).to.not.contain(TOKEN);
        } finally {
            await shim.close();
        }
    });

    it('answers isError when delegation is not configured, or configured with unexpanded ${VAR} placeholders', async () => {
        const unconfigured: Record<string, string>[] = [{}, {
            [protocol.QAAP_AGENT_DELEGATION_URL_ENV]: '${QAAP_DELEGATION_URL}',
            [protocol.QAAP_AGENT_DELEGATION_TOKEN_ENV]: '${QAAP_DELEGATION_TOKEN}',
        }];
        for (const env of unconfigured) {
            const shim = startQaapDelegateShim(env);
            try {
                const reply = await shim.request('tools/call', { name: 'qaaq_task_status', arguments: {} });
                expect(reply.result.isError).to.equal(true);
                expect(reply.result.content[0].text).to.match(/delegation is not configured/);
                expect((await shim.request('tools/list')).result.tools).to.have.length(Object.keys(protocol.QAAP_AGENT_DELEGATION_TOOLS).length);
            } finally {
                await shim.close();
            }
        }
    });

    it('answers isError when the backend cannot be reached', async () => {
        // Port 1 on loopback has no listener, so the connection is refused.
        const shim = startQaapDelegateShim({ [protocol.QAAP_AGENT_DELEGATION_URL_ENV]: 'http://127.0.0.1:1', [protocol.QAAP_AGENT_DELEGATION_TOKEN_ENV]: TOKEN });
        try {
            const reply = await shim.request('tools/call', { name: 'qaaq_task_status', arguments: {} });
            expect(reply.result.isError).to.equal(true);
            expect(reply.result.content[0].text).to.match(/could not reach the Qaaq backend/);
        } finally {
            await shim.close();
        }
    });

    it('sends progress notifications during a slow wait when the request carries a progressToken', async () => {
        handler = (req, res) => setTimeout(() => respondJson(200, { finished: [], pending: [], timedOut: true, totals: {} })(req, res), 400);
        const shim = startQaapDelegateShim(configuredEnv({ QAAP_DELEGATION_HEARTBEAT_MS: '50' }));
        try {
            const reply = await shim.request('tools/call', { name: 'qaaq_task_wait', arguments: { timeoutSec: 1 }, _meta: { progressToken: 'p-7' } });
            expect(reply.result.isError).to.equal(undefined);
            const progress = progressOf(shim.messages);
            expect(progress.length, `expected several heartbeats, got ${progress.length}`).to.be.at.least(2);
            expect(progress[0]).to.deep.equal({
                jsonrpc: '2.0',
                method: 'notifications/progress',
                params: { progressToken: 'p-7', progress: 1, message: 'waiting for delegated tasks' },
            });
            const countAtReply = progress.length;
            await sleep(150);
            expect(progressOf(shim.messages).length, 'no heartbeat after the call returned').to.equal(countAtReply);
        } finally {
            await shim.close();
        }
    });

    it('sends no progress notifications without a progressToken', async () => {
        handler = (req, res) => setTimeout(() => respondJson(200, { timedOut: true })(req, res), 150);
        const shim = startQaapDelegateShim(configuredEnv({ QAAP_DELEGATION_HEARTBEAT_MS: '20' }));
        try {
            await shim.request('tools/call', { name: 'qaaq_task_wait', arguments: {} });
            expect(progressOf(shim.messages)).to.have.length(0);
        } finally {
            await shim.close();
        }
    });

    it('notifications/cancelled aborts the in-flight request and sends no reply for it', async () => {
        let serverSawClose = false;
        handler = (_req, res) => {
            // Hold the response open until the client goes away.
            res.on('close', () => { serverSawClose = true; });
        };
        const shim = startQaapDelegateShim(configuredEnv());
        try {
            shim.send({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'qaaq_task_wait', arguments: { timeoutSec: 60 } } });
            for (let i = 0; i < 300 && !received.some(request => !request.res.writableEnded && request.url?.endsWith('/wait')); i++) {
                await sleep(10);
            }
            shim.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42, reason: 'user' } });
            await shim.request('ping');
            await sleep(100);
            expect(shim.messages.some(message => message.id === 42), 'no reply for the cancelled request').to.equal(false);
            expect(serverSawClose, 'backend request was aborted').to.equal(true);
        } finally {
            await shim.close();
        }
    });

    it('answers a parse error with -32700 and keeps running', async () => {
        const shim = startQaapDelegateShim({});
        try {
            shim.child.stdin.write('{not json\n');
            const error = await shim.waitFor(message => message.error?.code === -32700);
            expect(error.id).to.equal(null); // eslint-disable-line no-null/no-null
            expect((await shim.request('ping')).result).to.deep.equal({});
        } finally {
            await shim.close();
        }
    });
});
