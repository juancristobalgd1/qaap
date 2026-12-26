// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { toConversationSummary, type QaapAgentConversation, type QaapConversationDelegation } from '../common/qaap-agent-conversation';
import { QaapAgentDelegationService } from './qaap-agent-delegation-service';
import { QaapTrackedConversationMap } from './qaap-tracked-conversation-map';

/** Records what a restart pass does instead of doing it. */
class RecordingDelegationService extends QaapAgentDelegationService {
    readonly patched: string[] = [];
    readonly drained: string[] = [];
    readonly woken: string[] = [];
    readonly retired: string[] = [];

    protected override patchChild(childId: string): undefined {
        this.patched.push(childId);
        return undefined;
    }

    protected override drain(parentId: string): void {
        this.drained.push(parentId);
    }

    protected override scheduleWake(parentId: string): void {
        this.woken.push(parentId);
    }

    protected override async retireParent(parentId: string): Promise<void> {
        this.retired.push(parentId);
    }
}

function conversation(id: string, overrides: Partial<QaapAgentConversation> = {}): QaapAgentConversation {
    return {
        id, cwd: '/repo', agentId: 'claude', title: id, status: 'idle', createdAt: 1, updatedAt: 1,
        messages: [{ id: `${id}-u1`, role: 'user', content: 'work', createdAt: 1 }],
        ...overrides,
    };
}

function restored(initial: readonly QaapAgentConversation[]): { service: RecordingDelegationService; loads: string[] } {
    const disk = new Map(initial.map(conv => [conv.id, JSON.stringify(conv)]));
    const loads: string[] = [];
    const conversations = new QaapTrackedConversationMap();
    for (const [id, raw] of disk) {
        conversations.load(id, JSON.parse(raw) as QaapAgentConversation, raw);
    }
    conversations.attachColdStorage({
        maxHotEntries: 1,
        loadRow: id => {
            loads.push(id);
            return JSON.parse(disk.get(id)!) as QaapAgentConversation;
        },
    });
    const service = new RecordingDelegationService();
    Object.assign(service, {
        store: {
            conversations,
            get: (id: string) => conversations.get(id),
            listAllGroupedByCwd: () => [{ cwd: '/repo', conversations: initial.map(conv => toConversationSummary(conv)) }],
        },
    });
    return { service, loads };
}

describe('QaapAgentDelegationService restart pass', () => {

    it('loads no transcript when every delegated child was already delivered', () => {
        const parents = Array.from({ length: 5 }, (_, index) => conversation(`parent-${index}`));
        const children = Array.from({ length: 40 }, (_, index) => conversation(`child-${index}`, {
            parentConversationId: `parent-${index % 5}`,
            delegation: { isolation: 'readonly', depth: 1, deliveredAt: 2 },
        }));
        const { service, loads } = restored([...parents, ...children]);
        service.reconcile();
        expect(loads).to.deep.equal([]);
        expect([service.patched, service.drained, service.woken, service.retired]).to.deep.equal([[], [], [], []]);
    });

    it('acts on the same children and parents as a pass that reads every transcript', () => {
        let seed = 23;
        const pick = <T>(values: readonly T[]): T => values[(seed = (seed * 48271) % 2147483647) % values.length];
        for (let round = 0; round < 200; round++) {
            const parents = Array.from({ length: 4 }, (_, index) =>
                conversation(`parent-${index}`, { archived: pick([false, false, false, true]) }));
            const children = Array.from({ length: 10 }, (_, index) => {
                const messages = pick([true, true, false]);
                const startFailure = pick([undefined, undefined, 'boom']);
                const cancelRequested = pick([undefined, undefined, true]);
                const pendingPrompt = pick([undefined, undefined, 'go']);
                // Only a finished child is ever delivered: it ran, failed to start or was cancelled, and nothing is queued.
                const finished = pendingPrompt === undefined && (messages || startFailure !== undefined || cancelRequested === true);
                const deliveredAt = finished ? pick([undefined, 2]) : undefined;
                const delegation: QaapConversationDelegation = { isolation: 'readonly', depth: 1, startFailure, cancelRequested, pendingPrompt, deliveredAt };
                return conversation(`child-${index}`, {
                    parentConversationId: pick(['parent-0', 'parent-1', 'parent-2', 'parent-3', 'gone']),
                    // A fork has a parent and no delegation: it is not a child.
                    ...(pick([true, true, true, false]) ? { delegation } : {}),
                    ...(messages ? {} : { messages: [] }),
                });
            });
            const { service } = restored([...parents, ...children]);
            service.reconcile();

            // What the pass that read every child did, keeping only the calls that had something to do.
            const delegated = children.filter(child => child.delegation);
            const parentIds = [...new Set(delegated.map(child => child.parentConversationId!))];
            const of = (parentId: string) => delegated.filter(child => child.parentConversationId === parentId);
            const lost = parentIds.flatMap(of).filter(child => !child.messages.length && child.delegation!.pendingPrompt === undefined
                && !child.delegation!.startFailure && !child.delegation!.cancelRequested);
            const retired = parentIds.filter(id => parents.find(parent => parent.id === id)?.archived !== false);
            const live = parentIds.filter(id => !retired.includes(id));
            expect(service.patched).to.deep.equal(lost.map(child => child.id));
            expect(service.retired).to.deep.equal(retired);
            expect(service.drained).to.deep.equal(live.filter(id => of(id).some(child => child.delegation!.pendingPrompt !== undefined)));
            expect(service.woken).to.deep.equal(live.filter(id => of(id).some(child => child.delegation!.deliveredAt === undefined)));
        }
    });
});
