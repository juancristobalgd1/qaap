// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_BOOT_PREFETCH_MAX_AGE_MS,
    takeQaapBootPrefetch,
    type QaapBootPrefetchHost,
} from './qaap-boot-prefetch';
import { listAllConversationGroups, QAAP_AGENT_CONVERSATION_API_PATH } from './qaap-agent-conversation-client';
import { fetchAgentTaskListAll, invalidateAgentTaskListAllCache, QAAP_AGENT_TASK_API_PATH } from './qaap-agent-task-client';

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

describe('qaap-shared-core boot prefetch consumption', () => {
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        delete (globalThis as QaapBootPrefetchHost).__qaapBootPrefetch;
        invalidateAgentTaskListAllCache();
    });

    afterEach(() => {
        delete (globalThis as QaapBootPrefetchHost).__qaapBootPrefetch;
        invalidateAgentTaskListAllCache();
        globalThis.fetch = originalFetch;
    });

    it('consumes a fresh boot prefetch once and falls back to fetch after expiration', async () => {
        const path = `${QAAP_AGENT_CONVERSATION_API_PATH}/all`;
        (globalThis as QaapBootPrefetchHost).__qaapBootPrefetch = {
            [path]: {
                startedAt: Date.now(),
                response: Promise.resolve(jsonResponse({ groups: [{ cwd: '/repo', conversations: [] }] })),
            },
        };
        let fetchCalls = 0;
        globalThis.fetch = (async () => {
            fetchCalls++;
            return jsonResponse({ groups: [{ cwd: '/network', conversations: [] }] });
        }) as typeof fetch;

        const fromBoot = await listAllConversationGroups();
        expect(fromBoot.map(g => g.cwd)).to.deep.equal(['/repo']);
        expect(fetchCalls).to.equal(0);

        const fromNetwork = await listAllConversationGroups();
        expect(fromNetwork.map(g => g.cwd)).to.deep.equal(['/network']);
        expect(fetchCalls).to.equal(1);
    });

    it('uses boot prefetch for listAllAgentTasks unless forceRefresh is requested', async () => {
        const path = `${QAAP_AGENT_TASK_API_PATH}/all`;
        (globalThis as QaapBootPrefetchHost).__qaapBootPrefetch = {
            [path]: {
                startedAt: Date.now(),
                response: Promise.resolve(jsonResponse({ groups: [], agents: [{ id: 'codex', available: true }] })),
            },
        };
        let fetchCalls = 0;
        globalThis.fetch = (async () => {
            fetchCalls++;
            return jsonResponse({ groups: [], agents: [{ id: 'claude', available: true }] });
        }) as typeof fetch;

        const forced = await fetchAgentTaskListAll({ forceRefresh: true });
        expect(forced.agents.map(a => a.id)).to.deep.equal(['claude']);
        expect(fetchCalls).to.equal(1);

        invalidateAgentTaskListAllCache();
        const prefetched = await fetchAgentTaskListAll();
        expect(prefetched.agents.map(a => a.id)).to.deep.equal(['codex']);
        expect(fetchCalls).to.equal(1);
    });

    it('ignores expired boot prefetches', async () => {
        const path = `${QAAP_AGENT_CONVERSATION_API_PATH}/all`;
        (globalThis as QaapBootPrefetchHost).__qaapBootPrefetch = {
            [path]: {
                startedAt: Date.now() - QAAP_BOOT_PREFETCH_MAX_AGE_MS - 1,
                response: Promise.resolve(jsonResponse({ groups: [] })),
            },
        };
        expect(await takeQaapBootPrefetch(path, 10_000)).to.equal(undefined);
    });
});
