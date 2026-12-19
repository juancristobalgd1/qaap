// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import express = require('@theia/core/shared/express');
import * as http from 'http';
import type { AddressInfo } from 'net';
import {
    QAAP_AGENT_DEVICE_API_PATH,
    QAAP_AGENT_DEVICE_ROUTES,
    QAAP_DEVICE_ERROR_STATUS,
    QaapDeviceError,
    type QaapDeviceCaller,
    type QaapDeviceServiceApi,
} from '@theia/qaap-devices/lib/common/qaap-device-protocol';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import { QaapAgentDeviceEndpoint } from './qaap-agent-device-endpoint';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';

interface Reply {
    readonly status: number;
    readonly body: Record<string, unknown>;
    readonly cacheControl: string | null;
}

interface Call {
    readonly operation: string;
    readonly caller: QaapDeviceCaller;
    readonly request: Record<string, unknown>;
}

describe('QaapAgentDeviceEndpoint', () => {
    let server: http.Server;
    let baseUrl: string;
    let tokens: QaapToolGateTokenService;
    let tasks: Map<string, { id: string; cwd: string; readOnlyWorkspace?: boolean; delegationRole?: 'parent' | 'child' }>;
    let taskToConversation: Map<string, { conversationId: string }>;
    let conversations: Map<string, { id: string; cwd: string; parentConversationId?: string }>;
    let calls: Call[];
    let enabled: boolean;
    let failWith: Error | undefined;

    function record(operation: string, caller: QaapDeviceCaller, request: Record<string, unknown>): Record<string, unknown> {
        calls.push({ operation, caller, request });
        if (failWith) {
            throw failWith;
        }
        return { operation, ok: true };
    }

    const service = {
        isEnabled: (): boolean => enabled,
        list: async (caller: QaapDeviceCaller, request: Record<string, unknown>): Promise<unknown> => record('list', caller, request),
        open: async (caller: QaapDeviceCaller, request: Record<string, unknown>): Promise<unknown> => record('open', caller, request),
        run: async (caller: QaapDeviceCaller, request: Record<string, unknown>): Promise<unknown> => record('run', caller, request),
        screenshot: async (caller: QaapDeviceCaller, request: Record<string, unknown>): Promise<unknown> => record('screenshot', caller, request),
        close: async (caller: QaapDeviceCaller, request: Record<string, unknown>): Promise<unknown> => record('close', caller, request),
        flow: async (caller: QaapDeviceCaller, request: Record<string, unknown>): Promise<unknown> => record('flow', caller, request),
        find: async (caller: QaapDeviceCaller, request: Record<string, unknown>): Promise<unknown> => record('find', caller, request),
    } as unknown as QaapDeviceServiceApi;

    /** The owners the enablement was asked about, and whether the plugin is on for them. */
    let enablementAsked: (string | undefined)[];
    let pluginOn: boolean;
    const enablement = {
        isEnabledFor: async (owner: string | undefined): Promise<boolean> => {
            enablementAsked.push(owner);
            return pluginOn;
        },
    };

    async function send(path: string, payload: string, token?: string): Promise<Reply> {
        const res = await fetch(`${baseUrl}${path}`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(token ? { [QAAP_AGENT_DELEGATION_TOKEN_HEADER]: token } : {}),
            },
            body: payload,
        });
        const text = await res.text();
        let body: Record<string, unknown> = {};
        try {
            body = JSON.parse(text) as Record<string, unknown>;
        } catch {
            // Not JSON: the assertions look at the status and the body fields.
        }
        return { status: res.status, body, cacheControl: res.headers.get('cache-control') };
    }

    function post(operation: keyof typeof QAAP_AGENT_DEVICE_ROUTES, body: unknown, token?: string): Promise<Reply> {
        return send(`${QAAP_AGENT_DEVICE_API_PATH}${QAAP_AGENT_DEVICE_ROUTES[operation]}`, JSON.stringify(body), token);
    }

    function attachTask(taskId = 't1', extra: { readOnlyWorkspace?: boolean; delegationRole?: 'parent' | 'child' } = {}): void {
        tasks.set(taskId, { id: taskId, cwd: '/repo', ...extra });
        taskToConversation.set(taskId, { conversationId: 'c1' });
    }

    before(async () => {
        tokens = new QaapToolGateTokenService();
        tasks = new Map();
        taskToConversation = new Map();
        conversations = new Map();
        const endpoint = new QaapAgentDeviceEndpoint();
        Object.assign(endpoint, {
            tokens,
            devices: service,
            enablement,
            store: {
                taskToConversation,
                findTaskById: (id: string) => tasks.get(id),
                get: (id: string) => conversations.get(id),
            },
            env: () => ({}),
        });
        const app = express();
        endpoint.configure(app);
        server = http.createServer(app);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    beforeEach(() => {
        tasks.clear();
        taskToConversation.clear();
        conversations.clear();
        calls = [];
        enabled = true;
        enablementAsked = [];
        pluginOn = true;
        failWith = undefined;
        attachTask();
    });

    after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });

    describe('authentication', () => {
        it('answers 401 without a token or with an unknown one', async () => {
            const missing = await post('list', {});
            expect(missing.status).to.equal(401);
            expect(missing.body).to.deep.equal({ error: { code: 'unauthorized', message: 'Invalid or expired device token.' } });
            const unknown = await post('list', {}, 'f'.repeat(64));
            expect(unknown.status).to.equal(401);
            expect(calls).to.deep.equal([]);
        });

        it('refuses a token without the device scope, and the scopes do not cross', async () => {
            const preview = tokens.issueAgentMcp('t1', 'alice', '/repo', ['preview'])!;
            const reply = await post('list', {}, preview.token);
            expect(reply.status).to.equal(403);
            expect(reply.body.error).to.have.property('code', 'forbidden');
            const device = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            const preview2 = await send(`${QAAP_AGENT_DEVICE_API_PATH}/list`, '{}', device.token);
            expect(preview2.status).to.equal(200);
        });

        it('answers 404 disabled when the device service is off', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            enabled = false;
            const reply = await post('open', {}, token);
            expect(reply.status).to.equal(404);
            expect(reply.body).to.deep.equal({ error: { code: 'disabled', message: 'Device support is off on this server.' } });
            expect(calls).to.deep.equal([]);
        });

        it('refuses a token whose task is unknown to the backend', async () => {
            const { token } = tokens.issueAgentMcp('t2', 'alice', '/repo', ['device'])!;
            const reply = await post('list', {}, token);
            expect(reply.status).to.equal(403);
            expect(reply.body.error).to.have.property('code', 'forbidden');
        });
    });

    describe('routing and caller', () => {
        it('forwards every operation with the conversation and working directory of the token', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            expect((await post('list', { hostId: 'local' }, token)).status).to.equal(200);
            expect((await post('open', { platform: 'ios' }, token)).status).to.equal(200);
            expect((await post('run', { args: ['snapshot', '-i'], deviceId: 'UDID-1', timeoutMs: 5000 }, token)).status).to.equal(200);
            expect((await post('screenshot', {}, token)).status).to.equal(200);
            expect((await post('close', { shutdown: true }, token)).status).to.equal(200);
            expect(calls.map(call => call.operation)).to.deep.equal(['list', 'open', 'run', 'screenshot', 'close']);
            for (const call of calls) {
                expect(call.caller).to.deep.equal({ kind: 'agent', conversationId: 'c1', cwd: '/repo', readOnly: false });
            }
            expect(calls[2].request).to.deep.equal({ hostId: undefined, deviceId: 'UDID-1', args: ['snapshot', '-i'], timeoutMs: 5000 });
            expect(calls[4].request).to.deep.equal({ hostId: undefined, deviceId: undefined, shutdown: true });
        });

        it('falls back to the task id as conversation when the task has no turn', async () => {
            taskToConversation.clear();
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            expect((await post('list', {}, token)).status).to.equal(200);
            expect(calls[0].caller.conversationId).to.equal('t1');
        });

        it('answers no-store on every reply', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            expect((await post('list', {}, token)).cacheControl).to.equal('no-store');
            expect((await post('list', {})).cacheControl).to.equal('no-store');
        });
    });

    describe('read-only turns and delegated children', () => {
        it('lets a plan-mode turn list and screenshot, and refuses open, run and close before the service', async () => {
            attachTask('t1', { readOnlyWorkspace: true });
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            expect((await post('list', {}, token)).status).to.equal(200);
            expect((await post('screenshot', {}, token)).status).to.equal(200);
            expect(calls.map(call => call.caller.readOnly)).to.deep.equal([true, true]);
            for (const operation of ['open', 'run', 'close'] as const) {
                const reply = await post(operation, operation === 'run' ? { args: ['snapshot'] } : {}, token);
                expect(reply.status, operation).to.equal(403);
                expect(reply.body.error).to.have.property('code', 'forbidden');
            }
            expect(calls.map(call => call.operation)).to.deep.equal(['list', 'screenshot']);
        });

        it('treats a delegated child as read-only too', async () => {
            attachTask('t1', { delegationRole: 'child' });
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            expect((await post('screenshot', {}, token)).status).to.equal(200);
            expect((await post('run', { args: ['snapshot'] }, token)).status).to.equal(403);
            expect(calls.map(call => call.caller.readOnly)).to.deep.equal([true]);
        });

        it('makes a delegated child act for its parent conversation, whose open device it sees read-only', async () => {
            attachTask('t1', { delegationRole: 'child' });
            taskToConversation.set('t1', { conversationId: 'child-conv' });
            conversations.set('child-conv', { id: 'child-conv', cwd: '/repo', parentConversationId: 'parent-conv' });
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            expect((await post('list', {}, token)).status).to.equal(200);
            expect((await post('screenshot', {}, token)).status).to.equal(200);
            expect(calls.map(call => call.caller)).to.deep.equal([
                { kind: 'agent', conversationId: 'parent-conv', cwd: '/repo', readOnly: true },
                { kind: 'agent', conversationId: 'parent-conv', cwd: '/repo', readOnly: true }
            ]);
        });
    });

    describe('strict body parsing', () => {
        it('refuses a run timeout above 300 s with a 400, without reaching the service', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            const reply = await post('run', { args: ['snapshot'], timeoutMs: 300_001 }, token);
            expect(reply.status).to.equal(400);
            expect(reply.body.error).to.have.property('code', 'invalid');
            expect(calls).to.deep.equal([]);
        });

        it('answers 400 invalid for a malformed JSON body without reaching the service', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            const reply = await send(`${QAAP_AGENT_DEVICE_API_PATH}/run`, '{"args": [', token);
            expect(reply.status).to.equal(400);
            expect(reply.body.error).to.have.property('code', 'invalid');
            expect(calls).to.deep.equal([]);
        });

        it('refuses args that are not a non-empty string array', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            for (const args of ['press @e3', [], [1, 2], ['x'.repeat(1025)], Array.from({ length: 65 }, () => 'a')]) {
                const reply = await post('run', { args }, token);
                expect(reply.status, JSON.stringify(args).slice(0, 40)).to.equal(400);
                expect(reply.body.error).to.have.property('code', 'invalid');
            }
            expect(calls).to.deep.equal([]);
        });

        it('refuses a platform outside ios and android, a bad timeout and a non-boolean shutdown', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            expect((await post('open', { platform: 'windows' }, token)).status).to.equal(400);
            expect((await post('run', { args: ['snapshot'], timeoutMs: 10 }, token)).status).to.equal(400);
            expect((await post('run', { args: ['snapshot'], timeoutMs: 1.5 }, token)).status).to.equal(400);
            expect((await post('close', { shutdown: 'yes' }, token)).status).to.equal(400);
            expect((await post('list', { hostId: '' }, token)).status).to.equal(400);
            expect(calls).to.deep.equal([]);
        });

        it('ignores unknown fields', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            const reply = await post('run', { args: ['snapshot'], udid: 'other', cwd: '/elsewhere' }, token);
            expect(reply.status).to.equal(200);
            expect(calls[0].request).to.deep.equal({ hostId: undefined, deviceId: undefined, args: ['snapshot'], timeoutMs: undefined });
        });
    });

    describe('errors', () => {
        it('maps a QaapDeviceError to its code status and message', async () => {
            failWith = new QaapDeviceError('busy', 'The device is busy with another conversation.');
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            const reply = await post('open', {}, token);
            expect(reply.status).to.equal(409);
            expect(reply.body).to.deep.equal({ error: { code: 'busy', message: 'The device is busy with another conversation.' } });
        });

        it('answers an unexpected error as a fixed 500 message that quotes nothing', async () => {
            failWith = new Error('secret body text');
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            const reply = await post('run', { args: ['install', './App.app'] }, token);
            expect(reply.status).to.equal(500);
            expect(reply.body).to.deep.equal({ error: { code: 'failed', message: 'The device request failed.' } });
        });
    });

    describe('flow and find', () => {
        it('parses flow and find bodies and forwards them with the caller of the token', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            const flow = await post('flow', { steps: [{ op: 'tap', target: 'General' }], includeTree: false }, token);
            expect(flow.status).to.equal(200);
            const find = await post('find', { query: 'Wi-Fi', limit: 5 }, token);
            expect(find.status).to.equal(200);
            expect(calls.map(call => call.operation)).to.deep.equal(['flow', 'find']);
            expect(calls[0].caller).to.deep.equal({ kind: 'agent', conversationId: 'c1', cwd: '/repo', readOnly: false });
            expect(calls[0].request.steps).to.deep.equal([{ op: 'tap', target: 'General' }]);
            expect(calls[0].request.includeTree).to.equal(false);
            expect(calls[1].request.query).to.equal('Wi-Fi');
            expect(calls[1].request.limit).to.equal(5);
        });

        it('answers 400 invalid for a flow that breaks the schema, without reaching the service', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            const bodies: unknown[] = [
                {},
                { steps: [] },
                { steps: Array.from({ length: 31 }, () => ({ op: 'home' })) },
                { steps: [{ op: 'tap', target: 'A' }], udid: 'other' },
                { steps: [{ op: 'eval', target: 'A' }] },
            ];
            for (const body of bodies) {
                const reply = await post('flow', body, token);
                expect(reply.status, JSON.stringify(body).slice(0, 60)).to.equal(400);
                expect(reply.body.error).to.have.property('code', 'invalid');
            }
            expect((await post('find', { limit: 0 }, token)).status).to.equal(400);
            expect(calls).to.deep.equal([]);
        });

        it('lets a read-only turn find, and refuses flow before the service', async () => {
            attachTask('t1', { readOnlyWorkspace: true });
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            expect((await post('find', { query: 'Save' }, token)).status).to.equal(200);
            const refused = await post('flow', { steps: [{ op: 'tap', target: 'Save' }] }, token);
            expect(refused.status).to.equal(403);
            expect(refused.body.error).to.have.property('code', 'forbidden');
            expect(calls.map(call => call.operation)).to.deep.equal(['find']);
        });

        it('checks the owner plugin switch on every operation, with the token owner', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            pluginOn = false;
            const ops = [
                ['list', {}],
                ['open', {}],
                ['run', { args: ['snapshot'] }],
                ['screenshot', {}],
                ['flow', { steps: [{ op: 'home' }] }],
                ['find', {}],
            ] as const;
            for (const [operation, body] of ops) {
                const reply = await post(operation, body, token);
                expect(reply.status, operation).to.equal(QAAP_DEVICE_ERROR_STATUS.disabled);
                expect(reply.body).to.deep.equal({ error: { code: 'disabled', message: 'The Qaaq Devices plugin is turned off for this account.' } });
            }
            expect(calls).to.deep.equal([]);
            expect(enablementAsked).to.deep.equal(ops.map(() => 'alice'));
        });

        it('lets close through while the plugin is off, so a device left open can still be closed', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            pluginOn = false;
            const reply = await post('close', {}, token);
            expect(reply.status).to.equal(200);
            expect(calls.map(call => call.operation)).to.deep.equal(['close']);
        });

        it('serves the operations again once the owner turns the plugin back on', async () => {
            const { token } = tokens.issueAgentMcp('t1', 'alice', '/repo', ['device'])!;
            pluginOn = false;
            expect((await post('find', {}, token)).status).to.equal(QAAP_DEVICE_ERROR_STATUS.disabled);
            pluginOn = true;
            expect((await post('find', {}, token)).status).to.equal(200);
            expect(calls.map(call => call.operation)).to.deep.equal(['find']);
        });
    });
});
