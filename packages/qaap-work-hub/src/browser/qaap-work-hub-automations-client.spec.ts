// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapWorkHubAutomationsClient } from './qaap-work-hub-automations-client';

interface RecordedCall {
    url: string;
    init?: RequestInit;
}

function response(status: number, body?: unknown): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 403 ? 'Forbidden' : '',
        json: async () => {
            if (body === undefined) {
                throw new Error('no body');
            }
            return body;
        },
    } as Response;
}

describe('QaapWorkHubAutomationsClient', () => {

    it('talks to the routines API with the session cookie and JSON bodies', async () => {
        const calls: RecordedCall[] = [];
        const replies = [response(201, { id: 'r1' }), response(200, { id: 'r1', enabled: false }), response(204), response(200, { id: 'r1' })];
        const client = new QaapWorkHubAutomationsClient(async (url, init) => {
            calls.push({ url, init });
            return replies.shift()!;
        });
        expect(await client.create({ title: 'T', prompt: 'P', cwd: '/w' })).to.deep.equal({ id: 'r1' });
        expect(await client.update('r 1', { enabled: false })).to.deep.equal({ id: 'r1', enabled: false });
        expect(await client.remove('r1')).to.equal(undefined);
        await client.run('r1');
        expect(calls.map(call => `${call.init?.method} ${call.url}`)).to.deep.equal([
            'POST /qaap/api/work-hub-routines',
            'PATCH /qaap/api/work-hub-routines/r%201',
            'DELETE /qaap/api/work-hub-routines/r1',
            'POST /qaap/api/work-hub-routines/r1/run',
        ]);
        expect(calls.every(call => call.init?.credentials === 'include')).to.equal(true);
        expect(calls[0].init?.headers).to.deep.equal({ 'Content-Type': 'application/json' });
        expect(JSON.parse(String(calls[0].init?.body))).to.deep.equal({ title: 'T', prompt: 'P', cwd: '/w' });
        expect(calls[2].init?.headers).to.equal(undefined);
    });

    it('reports the API error message, or the status line when there is none', async () => {
        const replies = [response(400, { error: 'Fields cannot be empty.' }), response(403)];
        const client = new QaapWorkHubAutomationsClient(async () => replies.shift()!);
        const messages: string[] = [];
        for (const attempt of [() => client.create({ title: '', prompt: '', cwd: '' }), () => client.list()]) {
            try {
                await attempt();
            } catch (error) {
                messages.push((error as Error).message);
            }
        }
        expect(messages).to.deep.equal(['Fields cannot be empty.', '403 Forbidden']);
    });
});
