// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationSummaryDTO, QaapWorktreeApplyAction } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { MobileProjectsParallelUi } from './mobile-projects-parallel-ui';

describe('MobileProjectsParallelUi worktree landing', () => {
    const summary = {
        id: 'wt-1',
        cwd: '/tmp/qaap-worktrees/_dev/abcd1234',
        title: 'Add multiply',
        agentId: 'codex',
        worktreeBranch: 'qaap/worktree/abcd1234',
        parallelBaseCwd: '/tmp/project',
    } as unknown as QaapAgentConversationSummaryDTO;
    let originalFetch: typeof globalThis.fetch;

    beforeEach(() => {
        originalFetch = globalThis.fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    function respondWith(status: number, body: unknown): void {
        globalThis.fetch = (async () => new Response(JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' },
        })) as typeof globalThis.fetch;
    }

    function build(): { ui: MobileProjectsParallelUi; calls: string[] } {
        const calls: string[] = [];
        const ui = new MobileProjectsParallelUi({
            getAgents: () => [],
            onRunsChanged: () => calls.push('runsChanged'),
            onWorktreeConversationClosed: closed => calls.push(`closed:${closed.id}`),
            buildVariantTaskRow: () => document.createElement('div'),
        });
        return { ui, calls };
    }

    const choose = (ui: MobileProjectsParallelUi, action: QaapWorktreeApplyAction): Promise<void> =>
        (ui as unknown as { performParallelChoose(s: QaapAgentConversationSummaryDTO, a: QaapWorktreeApplyAction): Promise<void> })
            .performParallelChoose(summary, action);

    it('forgets the thread the server deleted after a successful merge, before refreshing runs', async () => {
        respondWith(200, { ok: true, branch: 'qaap/worktree/abcd1234' });
        const { ui, calls } = build();
        await choose(ui, 'merge');
        expect(calls).to.deep.equal(['closed:wt-1', 'runsChanged']);
    });

    it('discards the changes only after the user confirms it', async () => {
        const { ui, calls } = build();
        const sent: unknown[] = [];
        globalThis.fetch = (async (_url: string, init: RequestInit) => {
            sent.push(JSON.parse(String(init.body)));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof globalThis.fetch;
        let confirmed = false;
        const discard = ui as unknown as { confirmDiscard(): Promise<boolean>; discardWorktree(s: QaapAgentConversationSummaryDTO): Promise<void> };
        discard.confirmDiscard = async () => confirmed;
        await discard.discardWorktree(summary);
        expect(sent).to.deep.equal([]);
        confirmed = true;
        await discard.discardWorktree(summary);
        expect(sent).to.deep.equal([{ action: 'none' }]);
        expect(calls).to.deep.equal(['closed:wt-1', 'runsChanged']);
    });

    it('keeps the thread when the merge is refused', async () => {
        respondWith(200, { ok: false, reason: 'conflict', conflicts: ['src/math.ts'] });
        const { ui, calls } = build();
        await choose(ui, 'merge');
        expect(calls).to.deep.equal([]);
    });
});
