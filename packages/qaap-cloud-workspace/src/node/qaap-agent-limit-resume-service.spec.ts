// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAgentLimitResumeService } from './qaap-agent-limit-resume-service';

const NOW = Date.UTC(2026, 11, 23, 12);
const HOUR = 60 * 60 * 1000;

describe('QaapAgentLimitResumeService', () => {

    interface Harness { service: QaapAgentLimitResumeService; conv: () => QaapAgentConversation; set: (patch: Partial<QaapAgentConversation>) => void; runs: string[]; fail: () => void }

    function create(patch: Partial<QaapAgentConversation> = {}, options: { allowed?: boolean; error?: string; draining?: boolean } = {}): Harness {
        const error = options.error ?? "You've hit your session limit · resets in 3h";
        const conversations = new Map<string, QaapAgentConversation>();
        const runs: string[] = [];
        conversations.set('c1', {
            id: 'c1', cwd: '/repo', agentId: 'claude', title: 't', status: 'failed', createdAt: NOW, updatedAt: NOW,
            messages: [
                { id: 'u1', role: 'user', content: 'do it', createdAt: NOW, turnAgentId: 'claude' },
                { id: 'a1', role: 'agent', content: error, error, createdAt: NOW },
            ],
            ...patch,
        } as QaapAgentConversation);
        const service = new QaapAgentLimitResumeService();
        const store = {
            conversations,
            get: (id: string) => conversations.get(id),
            setLimitResume: (id: string, limitResume: QaapAgentConversation['limitResume']) => {
                conversations.set(id, { ...conversations.get(id)!, limitResume });
                return conversations.get(id);
            },
            taskRunner: { preferenceReaderForOwner: () => () => options.allowed },
            retry: async (id: string) => { runs.push(`retry ${id}`); },
            postUserMessage: (id: string, content: string, agentId: string) => { runs.push(`${agentId}: ${content.slice(0, 27)}`); },
        };
        Object.assign(service, { store, workGate: { shouldStartNewWork: () => !options.draining } });
        return {
            service, runs, conv: () => conversations.get('c1')!,
            set: next => { conversations.set('c1', { ...conversations.get('c1')!, ...next }); },
            fail: () => (service as unknown as { scheduleAutomatically(id: string, now: number): void }).scheduleAutomatically('c1', NOW),
        };
    }

    it('continues once when the limit resets, not before', async () => {
        const h = create();
        h.fail();
        expect(h.conv().limitResume).to.deep.equal({ at: NOW + 3 * HOUR, messageId: 'u1', attempt: 1 });
        expect(h.service.nextWorkAt()).to.equal(NOW + 3 * HOUR + 60_000);
        await h.service.tick(NOW + 3 * HOUR);
        expect(h.runs, 'a minute of grace').to.deep.equal([]);
        await h.service.tick(NOW + 3 * HOUR + 60_000);
        await h.service.tick(NOW + 4 * HOUR);
        expect(h.runs).to.deep.equal(['retry c1']);
        expect(h.service.nextWorkAt()).to.equal(undefined);
    });

    it('goes on from the work already done instead of starting again', async () => {
        const h = create();
        h.set({ messages: [h.conv().messages[0], { ...h.conv().messages[1], segments: [{ type: 'tool', id: 't', name: 'Edit' }] as never }] });
        h.fail();
        await h.service.tick(NOW + 4 * HOUR);
        expect(h.runs).to.deep.equal(['claude: Continue where you left off']);
    });

    it('asks for a plan again, so it never leaves Plan mode', async () => {
        const h = create();
        const [user, agent] = h.conv().messages;
        h.set({ messages: [{ ...user, content: '/plan the login page' }, { ...agent, segments: [{ type: 'tool', id: 't', name: 'Read' }] as never }] });
        h.fail();
        await h.service.tick(NOW + 4 * HOUR);
        expect(h.runs).to.deep.equal(['retry c1']);
    });

    it('stops waiting when the person went on with something else', async () => {
        const h = create();
        h.fail();
        h.set({ status: 'idle', messages: [...h.conv().messages, { id: 'u2', role: 'user', content: 'use another agent', createdAt: NOW + 1 } as never] });
        await h.service.tick(NOW + 4 * HOUR);
        expect([h.runs, h.conv().limitResume]).to.deep.equal([[], undefined]);
    });

    it('waits for a weekly limit only when the person asks', () => {
        const h = create({}, { error: "You've hit your weekly limit · resets in 40h" });
        h.fail();
        expect(h.conv().limitResume).to.equal(undefined);
        h.service.setByPerson('c1', true, NOW);
        expect(h.conv().limitResume?.at).to.equal(NOW + 40 * HOUR);
        h.service.setByPerson('c1', false, NOW);
        expect(h.conv().limitResume).to.equal(undefined);
    });

    it('never schedules a helper, a switched-off owner, another failure or a fourth time in a row', () => {
        for (const h of [
            create({ delegation: {} as never }), create({}, { allowed: false }), create({}, { error: 'Connection refused' }),
            create({ limitResume: { at: NOW - HOUR, messageId: 'u1', attempt: 3, firedAt: NOW - HOUR } }),
        ]) {
            const before = h.conv().limitResume;
            h.fail();
            expect(h.conv().limitResume).to.equal(before);
        }
        const other = create({}, { error: 'Connection refused' });
        expect(() => other.service.setByPerson('c1', true, NOW)).to.throw();
    });

    it('counts only continuations in a row: a message of the person starts again', async () => {
        const h = create({ limitResume: { at: NOW - HOUR, messageId: 'an earlier message', attempt: 3, firedAt: NOW - HOUR } });
        h.fail();
        expect(h.conv().limitResume).to.include({ attempt: 1, messageId: 'u1' });
        await h.service.tick(NOW + 4 * HOUR);
        h.fail();
        expect(h.conv().limitResume?.attempt).to.equal(2);
    });

    it('ends an automatic wait when the owner switches it off meanwhile, not one they asked for', async () => {
        const options: { allowed?: boolean } = {};
        const automatic = create({}, options);
        automatic.fail();
        const asked = create({}, options);
        asked.service.setByPerson('c1', true, NOW);
        options.allowed = false;
        await automatic.service.tick(NOW + 4 * HOUR);
        await asked.service.tick(NOW + 4 * HOUR);
        expect([automatic.runs, automatic.conv().limitResume, asked.runs]).to.deep.equal([[], undefined, ['retry c1']]);
    });

    it('leaves what is due for after a deploy', async () => {
        const h = create({}, { draining: true });
        h.fail();
        await h.service.tick(NOW + 4 * HOUR);
        expect([h.runs.length, h.conv().limitResume?.firedAt]).to.deep.equal([0, undefined]);
    });
});
