// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as path from 'path';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import type { QaapAgentTask, QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { combineTurnSpawnGates, resolveAttachmentSeedBaseCwd, seedWorktreeTurnAttachments } from './qaap-agent-conversation-store-attachment-seed';
import type { QaapAgentTaskCreateOptions } from './qaap-agent-task-spawn-gate';

const BASE = path.resolve('/repo');
const WORKTREE = path.resolve('/worktrees/alice/abcd1234');
const ATTACHED = 'The user attached the following context with this message.\n\n'
    + '### imageContext: .qaap-attachments/a1b2c3d4/shot.png\n'
    + 'Workspace image attached: .qaap-attachments/a1b2c3d4/shot.png (image/png).\n\n---\n\n@shell echo look';

interface SeedCall { readonly baseCwd: string; readonly worktreePath: string; readonly texts: readonly string[] }

class TestableQaapAgentConversationStore extends QaapAgentConversationStore {
    override isDirectory(): boolean {
        return true;
    }
    override async persist(): Promise<void> { /* no-op */ }
    override fire(): void { /* no-op */ }
}

function storeWithSeeder(): { store: TestableQaapAgentConversationStore; seeds: SeedCall[]; options: Array<QaapAgentTaskCreateOptions | undefined> } {
    const seeds: SeedCall[] = [];
    const options: Array<QaapAgentTaskCreateOptions | undefined> = [];
    const store = new TestableQaapAgentConversationStore();
    let taskCount = 0;
    Object.assign(store, {
        streamMetrics: { recordLatencyMark: () => undefined },
        conversationWorktrees: {
            seedComposerAttachments: async (baseCwd: string, worktreePath: string, texts: readonly string[]) => {
                seeds.push({ baseCwd, worktreePath, texts });
            },
        },
        taskRunner: {
            isAdmissionClosedForDeploy: () => false,
            defaultAgent: () => 'shell',
            normalizeAgentId: (agentId: string) => agentId === 'shell' ? 'shell' : undefined,
            create: (request: QaapCreateAgentTaskRequest, owner?: string, createOptions?: QaapAgentTaskCreateOptions): QaapAgentTask => {
                options.push(createOptions);
                return {
                    id: `task-${++taskCount}`,
                    title: request.title ?? '',
                    command: request.command ?? '',
                    cwd: request.cwd,
                    state: 'running',
                    createdAt: 1,
                    ownerLogin: owner,
                };
            },
        },
    });
    return { store, seeds, options };
}

function conversation(overrides: Partial<QaapAgentConversation>): QaapAgentConversation {
    return {
        id: 'c1', cwd: WORKTREE, agentId: 'codex', title: 'T', status: 'idle', createdAt: 0, updatedAt: 0,
        messages: [
            { id: 'u1', role: 'user', content: ATTACHED, createdAt: 1 },
            { id: 'a1', role: 'agent', content: 'see .qaap-attachments/ffffffff/agent.png', createdAt: 2 },
            { id: 'u2', role: 'user', content: 'and now?', createdAt: 3 },
        ],
        ...overrides,
    };
}

describe('worktree turn attachment seeding', () => {

    it('seeds a worktree conversation turn with the user texts that name attachments, through the spawn gate', async () => {
        const { store, seeds, options } = storeWithSeeder();
        const created = store.create({ cwd: WORKTREE, parallelBaseCwd: BASE, agent: 'shell', message: ATTACHED }, 'alice');

        expect(options[0]?.spawnGate).to.be.instanceOf(Promise);
        await options[0]!.spawnGate;
        expect(seeds).to.deep.equal([{ baseCwd: BASE, worktreePath: WORKTREE, texts: [ATTACHED] }]);

        // A later turn without new attachments still re-seeds the earlier ones (fresh worktree, cleaned folder).
        await new Promise(resolve => setTimeout(resolve, 0));
        store.conversations.set(created.id, { ...store.conversations.get(created.id)!, status: 'idle' });
        store.postUserMessage(created.id, '@shell echo again');
        await options[1]?.spawnGate;
        expect(seeds).to.have.length(2);
        expect(seeds[1].texts).to.deep.equal([ATTACHED]);
    });

    it('does not seed a conversation that runs in the project itself', async () => {
        const { store, seeds, options } = storeWithSeeder();
        store.create({ cwd: BASE, agent: 'shell', message: ATTACHED }, 'alice');
        expect(options[0]?.spawnGate).to.be.instanceOf(Promise); // the pre-turn checkpoint gate only
        await options[0]!.spawnGate;
        expect(seeds).to.deep.equal([]);
    });

    it('passes only user messages that mention the attachments folder', async () => {
        const calls: SeedCall[] = [];
        const gate = seedWorktreeTurnAttachments({
            seedComposerAttachments: async (baseCwd, worktreePath, texts) => { calls.push({ baseCwd, worktreePath, texts }); },
        }, conversation({ parallelBaseCwd: BASE }), () => undefined);
        expect(gate).to.be.instanceOf(Promise);
        await gate;
        expect(calls).to.deep.equal([{ baseCwd: BASE, worktreePath: WORKTREE, texts: [ATTACHED] }]);
    });

    it('returns no gate when nothing names an attachment or there is no seeder', () => {
        let called = false;
        const seeder = { seedComposerAttachments: async (): Promise<void> => { called = true; } };
        const plain = conversation({ parallelBaseCwd: BASE, messages: [{ id: 'u1', role: 'user', content: 'hello', createdAt: 1 }] });
        expect(seedWorktreeTurnAttachments(seeder, plain, () => undefined)).to.equal(undefined);
        expect(seedWorktreeTurnAttachments(undefined, conversation({ parallelBaseCwd: BASE }), () => undefined)).to.equal(undefined);
        expect(seedWorktreeTurnAttachments(seeder, conversation({ parallelBaseCwd: WORKTREE }), () => undefined)).to.equal(undefined);
        expect(called).to.equal(false);
    });

    it('bounds the gate: a slow copy never holds the turn past the budget', async () => {
        const gate = seedWorktreeTurnAttachments({
            seedComposerAttachments: () => new Promise<void>(() => undefined),
        }, conversation({ parallelBaseCwd: BASE }), () => undefined, 20);
        const started = Date.now();
        await gate;
        expect(Date.now() - started).to.be.lessThan(1000);
    });

    it('resolves the source project of a fork through its parent', () => {
        const parent = conversation({ id: 'p', cwd: BASE });
        const fork = conversation({ id: 'f', worktreeBranch: 'qaap/worktree/abcd1234', forkedFromId: 'p' });
        expect(resolveAttachmentSeedBaseCwd(fork, id => id === 'p' ? parent : undefined)).to.equal(BASE);
        expect(resolveAttachmentSeedBaseCwd(conversation({}), () => parent)).to.equal(undefined);
    });

    it('combines gates and tolerates a rejected one', async () => {
        expect(combineTurnSpawnGates(undefined, undefined)).to.equal(undefined);
        const single = Promise.resolve();
        expect(combineTurnSpawnGates(single, undefined)).to.equal(single);
        await combineTurnSpawnGates(Promise.reject(new Error('boom')), Promise.resolve());
    });
});
