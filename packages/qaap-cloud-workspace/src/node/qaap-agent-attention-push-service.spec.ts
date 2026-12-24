// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapAgentAttentionPushService } from './qaap-agent-attention-push-service';

describe('QaapAgentAttentionPushService', () => {

    const setup = (): { service: QaapAgentAttentionPushService; pushes: any[]; stdio: any[]; asks: any[]; secrets: any[]; task: any } => {
        const pushes: any[] = [];
        const stdio: any[] = [];
        const asks: any[] = [];
        const secrets: any[] = [];
        const task = { id: 't1', state: 'running', title: 'Fix login', cwd: '/app', ownerLogin: 'alice' };
        const service = new QaapAgentAttentionPushService();
        Object.assign(service, {
            tasks: { list: () => [task, { ...task, id: 't2', state: 'completed' }], listPendingQaiqControlRequests: () => stdio, conversationIdForTask: () => 'c1' },
            asks: { list: () => asks },
            secrets: { listPending: () => secrets },
            push: { notify: async (request: unknown) => { pushes.push(request); return { sent: 1, failed: 0 }; } },
        });
        return { service, pushes, stdio, asks, secrets, task };
    };

    it('notifies once about a request that is still waiting at the next look, without what it asks', () => {
        const { service, pushes, asks } = setup();
        asks.push({ requestId: 'r1', toolName: 'Bash', toolInput: { command: 'cat ~/.ssh/id_rsa' } });
        service.check();
        expect(pushes).to.deep.equal([]);
        service.check();
        service.check();
        expect(pushes).to.have.length(1);
        expect(pushes[0]).to.include({ kind: 'attention', userLogin: 'alice', conversationId: 'c1', route: 'conversation', title: 'An agent needs your permission', body: 'Fix login is waiting for you.' });
        expect(JSON.stringify(pushes)).to.not.contain('id_rsa');
    });

    it('says nothing when it was answered on screen, and notifies again about a new question or a private value', () => {
        const { service, pushes, stdio, secrets, task } = setup();
        stdio.push({ requestId: 'r1', toolName: 'AskUserQuestion' });
        service.check();
        stdio.length = 0;
        service.check();
        expect(pushes).to.deep.equal([]);
        stdio.push({ requestId: 'r2', toolName: 'AskUserQuestion' });
        secrets.push({ id: 's1' });
        service.check();
        service.check();
        expect(pushes.map(push => push.title)).to.deep.equal(['An agent has a question for you', 'An agent has a question for you']);
        task.state = 'completed';
        service.check();
        task.state = 'running';
        service.check();
        expect(pushes).to.have.length(2);
    });
});
