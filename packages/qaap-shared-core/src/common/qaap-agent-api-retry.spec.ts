// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { AsyncLocalStorage } from 'async_hooks';
import { expect } from 'chai';
import * as sinon from 'sinon';
import { listAllConversationGroups } from './qaap-agent-conversation-client';
import { fetchAgentApprovals } from './qaap-agent-approval-client';
import { fetchAgentTaskListAll, invalidateAgentTaskListAllCache } from './qaap-agent-task-client';

describe('Qaap agent GET APIs recover from transient gateway errors', () => {
    const originalFetch = globalThis.fetch;
    let clock: sinon.SinonFakeTimers;

    beforeEach(() => {
        // Another spec may have cached the task list; start every run from a cold cache.
        invalidateAgentTaskListAllCache();
        clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        clock.restore();
        invalidateAgentTaskListAllCache();
    });

    it('retries task, approval, and conversation snapshots after a 502', async () => {
        const attempts = new Map<string, number>();
        // Marks the requests this test makes: a late timer of another spec may fetch the same path meanwhile, and only
        // the test's own attempts count.
        const own = new AsyncLocalStorage<true>();
        globalThis.fetch = (async input => {
            const url = String(input);
            if (!own.getStore()) {
                return new Response('{}', { status: 200 });
            }
            const count = (attempts.get(url) ?? 0) + 1;
            attempts.set(url, count);
            if (count === 1) {
                return new Response('{}', { status: 502 });
            }
            const body = url.includes('/agent-tasks/')
                ? { agents: [], agentConfigured: false, qaiqInstalled: false, qaiqModels: [] }
                : url.includes('/agent-approvals')
                    ? { approvals: [] }
                    : { groups: [] };
            return new Response(JSON.stringify(body), { status: 200 });
        }) as typeof fetch;

        const tasks = own.run(true, () => fetchAgentTaskListAll());
        await clock.tickAsync(700);
        expect((await tasks).agents).to.deep.equal([]);

        const approvals = own.run(true, () => fetchAgentApprovals());
        await clock.tickAsync(700);
        expect(await approvals).to.deep.equal([]);

        const conversations = own.run(true, () => listAllConversationGroups());
        // A stray request of the same path between the first attempt and its retry, as a late timer of another spec makes it.
        await clock.tickAsync(0);
        await globalThis.fetch('/qaap/api/agent-conversations/all');
        await clock.tickAsync(700);
        expect(await conversations).to.deep.equal([]);
        // Count by path, not insertion order, so a stray request from another spec cannot shift the result.
        const attemptsFor = (path: string): number | undefined => [...attempts].find(([url]) => url.endsWith(path))?.[1];
        expect({
            tasks: attemptsFor('/agent-tasks/all'),
            approvals: attemptsFor('/agent-approvals'),
            conversations: attemptsFor('/agent-conversations/all'),
        }, JSON.stringify([...attempts])).to.deep.equal({ tasks: 2, approvals: 2, conversations: 2 });
    });
});
