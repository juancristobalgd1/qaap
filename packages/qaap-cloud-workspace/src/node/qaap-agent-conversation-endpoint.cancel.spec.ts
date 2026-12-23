// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAgentConversationEndpoint } from './qaap-agent-conversation-endpoint';

/** A Stop the cloud cannot carry out is refused: "stopped" for a task that goes on running on a computer is a lie. */
describe('QaapAgentConversationEndpoint cancel', () => {

    let savedTenant: string | undefined;
    let cancelled: string[];

    beforeEach(() => {
        savedTenant = process.env.QAAP_TENANT_BACKEND_MODE;
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        cancelled = [];
    });

    afterEach(() => {
        if (savedTenant === undefined) {
            delete process.env.QAAP_TENANT_BACKEND_MODE;
        } else {
            process.env.QAAP_TENANT_BACKEND_MODE = savedTenant;
        }
    });

    function cancel(handoff: QaapAgentConversation['handoff']): { statusCode: number; body: { error?: string; id?: string } } {
        const conv = { id: 'conv-1', handoff } as QaapAgentConversation;
        const endpoint = Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint;
        Object.assign(endpoint, {
            getConversationIfOwned: () => conv,
            store: { cancel: (id: string) => { cancelled.push(id); return conv; } },
        });
        const res = {
            statusCode: 200,
            body: {},
            status(code: number): unknown { this.statusCode = code; return this; },
            json(payload: object): unknown { this.body = payload; return this; },
        };
        (endpoint as unknown as { handleCancel(req: unknown, res: unknown): void }).handleCancel({ params: { id: 'conv-1' }, body: {} }, res);
        return res;
    }

    it('stops an ordinary cloud conversation', () => {
        expect(cancel(undefined).statusCode).to.equal(200);
        expect(cancelled).to.deep.equal(['conv-1']);
    });

    it('refuses a task that runs on a computer', () => {
        const res = cancel({ state: 'local', epoch: 2, movedToDevice: { deviceId: 'pc-1', at: 1 } } as QaapAgentConversation['handoff']);
        expect(res.statusCode).to.equal(409);
        expect(res.body.error).to.contain('runs on your computer');
        expect(cancelled).to.deep.equal([]);
    });

    it('refuses a task on its way to a computer', () => {
        const res = cancel({ state: 'cloud', epoch: 1, pendingDevice: { deviceId: 'pc-1', requestId: 'r', requestedAt: 1 } } as QaapAgentConversation['handoff']);
        expect(res.statusCode).to.equal(409);
        expect(res.body.error).to.contain('moving to your computer');
        expect(cancelled).to.deep.equal([]);
    });

    it('stops a task that came back to the cloud', () => {
        expect(cancel({ state: 'cloud', epoch: 3, movedToDevice: { deviceId: 'pc-1', at: 1 } } as QaapAgentConversation['handoff']).statusCode).to.equal(200);
        expect(cancelled).to.deep.equal(['conv-1']);
    });
});
