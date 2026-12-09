// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapAgentConversationEvent, QaapAgentConversationSummary } from '../common/qaap-agent-conversation';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';

describe('QaapAgentConversationStore linked worktree source', () => {
    let root: string;
    let clone: string;
    let worktree: string;
    let store: QaapAgentConversationStore;
    let enqueued: QaapAgentConversationEvent[];

    const summary = (cwd: string, extra: Partial<QaapAgentConversationSummary> = {}): QaapAgentConversationSummary => ({
        id: 'c1', cwd, agentId: 'claude', title: 't', status: 'idle', createdAt: 1, updatedAt: 1, messageCount: 1, ...extra,
    } as QaapAgentConversationSummary);

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-store-linked-wt-')));
        clone = path.join(root, 'acme', 'web');
        worktree = path.join(root, 'acme', 'QA-R4-pr');
        fs.mkdirSync(path.join(clone, '.git', 'worktrees', 'QA-R4-pr'), { recursive: true });
        fs.mkdirSync(worktree, { recursive: true });
        fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(clone, '.git', 'worktrees', 'QA-R4-pr')}\n`);
        enqueued = [];
        store = Object.create(QaapAgentConversationStore.prototype) as QaapAgentConversationStore;
        Object.assign(store, {
            linkedWorktreeSourceByCwd: new Map(),
            sseBatcher: { enqueue: (event: QaapAgentConversationEvent) => enqueued.push(event) },
        });
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('adds the source clone of an IDE-made linked worktree, and never sets parallelBaseCwd', () => {
        const enriched = store.withLinkedWorktreeSource(summary(worktree));
        expect(enriched.linkedWorktreeSourceCwd).to.equal(clone.split(path.sep).join('/'));
        expect(enriched.parallelBaseCwd).to.equal(undefined);
    });

    it('leaves clones and Qaap task worktrees (parallelBaseCwd) alone, and reads each cwd once', () => {
        expect(store.withLinkedWorktreeSource(summary(clone)).linkedWorktreeSourceCwd).to.equal(undefined);
        const task = summary(worktree, { parallelBaseCwd: '/elsewhere' });
        expect(store.withLinkedWorktreeSource(task)).to.equal(task);

        store.withLinkedWorktreeSource(summary(worktree));
        fs.rmSync(path.join(worktree, '.git'));
        expect(store.withLinkedWorktreeSource(summary(worktree)).linkedWorktreeSourceCwd, 'cached per cwd').to.equal(clone.split(path.sep).join('/'));
    });

    it('enriches created/updated events on their way to the SSE stream', () => {
        store.fire({ type: 'updated', conversation: summary(worktree) });
        const event = enqueued[0] as { conversation: QaapAgentConversationSummary };
        expect(event.conversation.linkedWorktreeSourceCwd).to.equal(clone.split(path.sep).join('/'));
    });
});
