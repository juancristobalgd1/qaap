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
import {
    listAllConversationGroups,
    listAllConversationGroupsSnapshot,
    QAAP_AGENT_CONVERSATION_API_PATH,
} from './qaap-agent-conversation-client';
import { QaapLiveFeedCursor } from './qaap-live-feed-cursor';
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

    it('preserves snapshot epoch/seq from boot prefetch so SSE fallback can resume and replay intervening events', async () => {
        const path = `${QAAP_AGENT_CONVERSATION_API_PATH}/all`;
        (globalThis as QaapBootPrefetchHost).__qaapBootPrefetch = {
            [path]: {
                startedAt: Date.now(),
                response: Promise.resolve(jsonResponse({
                    groups: [{ cwd: '/repo', conversations: [] }],
                    epoch: 'epoch-boot-1',
                    seq: 42,
                })),
            },
        };

        const snapshot = await listAllConversationGroupsSnapshot();
        expect(snapshot.fromBootPrefetch).to.equal(true);
        expect(snapshot.epoch).to.equal('epoch-boot-1');
        expect(snapshot.seq).to.equal(42);

        const cursor = new QaapLiveFeedCursor({
            send: () => true,
            applyFrame: () => undefined,
            applyResync: () => undefined,
            fetchThread: async () => undefined,
        });
        expect(cursor.sseResumeQuery()).to.equal('');
        expect(cursor.seedFromSnapshot(snapshot.epoch, snapshot.seq, { resetForReplay: true })).to.equal(true);
        expect(cursor.sseResumeQuery()).to.equal('?lastEventId=epoch-boot-1%3A42');
    });
});
