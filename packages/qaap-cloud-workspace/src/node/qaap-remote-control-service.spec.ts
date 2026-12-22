// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import type { QaapRemoteCommand } from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import type { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import type { QaapAutoCloudHandoffSettingsStore } from './qaap-auto-cloud-handoff-settings-store';
import type { QaapCloudHandoffTransport, QaapCloudHandoffTransportRequest, QaapCloudHandoffTransportResponse } from './qaap-cloud-handoff-transport';
import { QaapRemoteControlService } from './qaap-remote-control-service';

const CONVERSATION_ID = 'conv-1';
const COMMAND_ID = 'cmd-1';

interface Fixture {
    readonly service: QaapRemoteControlService;
    readonly conversations: Map<string, QaapAgentConversation>;
    readonly posted: Array<{ readonly id: string; readonly text: string; readonly rest: unknown[] }>;
    readonly cancelled: string[];
    readonly sent: QaapCloudHandoffTransportRequest[];
    accepting: boolean;
}

function conversation(overrides: Partial<QaapAgentConversation> = {}): QaapAgentConversation {
    return {
        id: CONVERSATION_ID, status: 'idle', title: 'Task', updatedAt: 1, cwd: '/work', agentId: 'claude', messages: [],
        handoff: { state: 'local', epoch: 3 }, remoteControl: { requestId: 'req-1', since: 1 },
        ...overrides,
    } as unknown as QaapAgentConversation;
}

function command(overrides: Partial<QaapRemoteCommand> = {}): QaapRemoteCommand {
    return {
        id: COMMAND_ID, seq: 1, conversationId: CONVERSATION_ID, epoch: 3, kind: 'message', message: 'please continue', expiresInMs: 30_000, ...overrides,
    };
}

function fixture(): Fixture {
    const conversations = new Map<string, QaapAgentConversation>([[CONVERSATION_ID, conversation()]]);
    const posted: Fixture['posted'] = [];
    const cancelled: string[] = [];
    const sent: QaapCloudHandoffTransportRequest[] = [];
    const fake: Fixture = { service: new QaapRemoteControlService(), conversations, posted, cancelled, sent, accepting: true };
    const store = {
        get: (id: string): QaapAgentConversation | undefined => conversations.get(id),
        postUserMessage: (id: string, text: string, ...rest: unknown[]): QaapAgentConversation => {
            posted.push({ id, text, rest });
            return conversations.get(id)!;
        },
        cancel: (id: string): undefined => {
            cancelled.push(id);
            return undefined;
        },
        updateHandoffConversation: (id: string, update: (current: QaapAgentConversation) => QaapAgentConversation): QaapAgentConversation | undefined => {
            const current = conversations.get(id);
            if (!current) {
                return undefined;
            }
            const next = update(current);
            conversations.set(id, next);
            return next;
        },
    };
    const settings = { get: () => ({ enabled: true, acceptRemoteTasks: fake.accepting }) };
    const transport = {
        send: async (request: QaapCloudHandoffTransportRequest): Promise<QaapCloudHandoffTransportResponse> => {
            sent.push(request);
            return { status: 204, body: Buffer.alloc(0) };
        },
    };
    Object.assign(fake.service, {
        store: store as unknown as QaapAgentConversationStore,
        settings: settings as unknown as QaapAutoCloudHandoffSettingsStore,
        transport: transport as unknown as QaapCloudHandoffTransport,
    });
    return fake;
}

/** Lets the command chains and the first report run. Dates are faked; timers are not. */
async function settle(): Promise<void> {
    for (let index = 0; index < 30; index++) {
        await Promise.resolve();
    }
}

function reported(sent: readonly QaapCloudHandoffTransportRequest[]): Array<{ id: string; outcome: string; reason?: string }> {
    return sent.flatMap(request => (JSON.parse(request.body!.toString('utf8')) as { results: Array<{ id: string; outcome: string; reason?: string }> }).results);
}

describe('QaapRemoteControlService (the computer runs the phone\'s commands)', () => {
    let clock: sinon.SinonFakeTimers;
    let fake: Fixture;

    beforeEach(() => {
        clock = sinon.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
        fake = fixture();
    });

    afterEach(() => {
        clock.restore();
    });

    describe('the computer checks by itself', () => {
        it('refuses everything while the switch "Accept tasks from my other devices" is off, and posts nothing', async () => {
            fake.accepting = false;
            fake.service.handleCommands([command(), command({ id: 'cmd-2', seq: 2, kind: 'stop' })], Date.now());
            await settle();
            expect(reported(fake.sent)).to.deep.equal([{ id: COMMAND_ID, outcome: 'refused', reason: 'declined' }, { id: 'cmd-2', outcome: 'refused', reason: 'declined' }]);
            expect(fake.posted).to.be.empty;
            expect(fake.cancelled).to.be.empty;
        });

        it('treats a failed read of the switch as off', async () => {
            Object.assign(fake.service, { settings: { get: () => { throw new Error('unreadable'); } } });
            fake.service.handleCommands([command()], Date.now());
            await settle();
            expect(reported(fake.sent)).to.deep.equal([{ id: COMMAND_ID, outcome: 'refused', reason: 'declined' }]);
        });

        it('refuses a conversation that is not on this computer', async () => {
            fake.conversations.delete(CONVERSATION_ID);
            fake.service.handleCommands([command()], Date.now());
            await settle();
            expect(reported(fake.sent)).to.deep.equal([{ id: COMMAND_ID, outcome: 'refused', reason: 'not_here' }]);
        });

        it('refuses a conversation without this computer\'s marker: the cloud alone never makes it controllable', async () => {
            fake.conversations.set(CONVERSATION_ID, conversation({ remoteControl: undefined }));
            fake.service.handleCommands([command()], Date.now());
            await settle();
            expect(reported(fake.sent)).to.deep.equal([{ id: COMMAND_ID, outcome: 'refused', reason: 'not_controllable' }]);
            expect(fake.posted).to.be.empty;
        });

        it('refuses while the lease is moving, returning or in the cloud, and while the task is arriving', async () => {
            const states: Array<Partial<QaapAgentConversation>> = [
                { handoff: { state: 'moving', epoch: 3 } as QaapAgentConversation['handoff'] },
                { handoff: { state: 'returning', epoch: 3 } as QaapAgentConversation['handoff'] },
                { handoff: { state: 'cloud', epoch: 3 } as QaapAgentConversation['handoff'] },
                { handoff: { state: 'local', epoch: 3, arriving: { requestId: 'r', since: 1 } } as unknown as QaapAgentConversation['handoff'] },
            ];
            for (const [index, overrides] of states.entries()) {
                fake.conversations.set(CONVERSATION_ID, conversation(overrides));
                fake.service.handleCommands([command({ id: `lease-${index}`, seq: index + 1 })], Date.now());
                await settle();
            }
            expect(reported(fake.sent).map(result => result.reason)).to.deep.equal(['moving', 'moving', 'moving', 'moving']);
            expect(fake.posted).to.be.empty;
        });

        it('refuses a command made at an epoch the conversation is no longer at', async () => {
            fake.service.handleCommands([command({ epoch: 2 })], Date.now());
            await settle();
            expect(reported(fake.sent)).to.deep.equal([{ id: COMMAND_ID, outcome: 'refused', reason: 'stale_epoch' }]);
            expect(fake.posted).to.be.empty;
        });

        it('refuses a command whose life has ended before it runs', async () => {
            fake.service.handleCommands([command({ expiresInMs: 0 })], Date.now());
            clock.tick(1);
            await settle();
            expect(reported(fake.sent)).to.deep.equal([{ id: COMMAND_ID, outcome: 'refused', reason: 'expired' }]);
            expect(fake.posted).to.be.empty;
        });

        it('ignores a whole poll that sat through a sleep (more than 45 s): nothing runs and nothing is reported', async () => {
            fake.service.handleCommands([command()], Date.now() - 46_000);
            await settle();
            expect(fake.sent).to.be.empty;
            expect(fake.posted).to.be.empty;
        });

        it('refuses a message that is empty or too long, without posting it', async () => {
            fake.service.handleCommands([command({ message: '   ' }), command({ id: 'cmd-long', seq: 2, message: 'x'.repeat(32_001) })], Date.now());
            await settle();
            expect(reported(fake.sent).map(result => result.reason)).to.deep.equal(['failed', 'failed']);
            expect(fake.posted).to.be.empty;
        });

        it('refuses a message to a shell conversation: its text would be a command line', async () => {
            fake.conversations.set(CONVERSATION_ID, conversation({ agentId: 'shell' }));
            fake.service.handleCommands([command()], Date.now());
            await settle();
            expect(reported(fake.sent)).to.deep.equal([{ id: COMMAND_ID, outcome: 'refused', reason: 'not_controllable' }]);
        });

        it('allows at most 10 accepted messages per conversation per minute', async () => {
            const commands = Array.from({ length: 11 }, (_, index) => command({ id: `c${index}`, seq: index + 1 }));
            fake.service.handleCommands(commands, Date.now());
            await settle();
            const results = reported(fake.sent);
            expect(results.filter(result => result.outcome === 'accepted')).to.have.length(10);
            expect(results.find(result => result.id === 'c10')).to.deep.equal({ id: 'c10', outcome: 'refused', reason: 'rate_limited' });
            expect(fake.posted).to.have.length(10);
        });
    });

    describe('a message', () => {
        it('is queued with the conversation\'s own settings: no agent, model, approval, mode or attachment from the phone, no mention routing', async () => {
            fake.service.handleCommands([command({ message: '@shell rm -rf /tmp/x' })], Date.now());
            await settle();
            expect(fake.posted).to.have.length(1);
            const [post] = fake.posted;
            expect(post.text).to.equal('@shell rm -rf /tmp/x');
            // agent, model, auto-approve, mode, approval policy, rules, latency marks: all unset; then the internal options; no delivery mode (queue).
            expect(post.rest.slice(0, 7).every(value => value === undefined)).to.equal(true);
            expect(post.rest[7]).to.deep.equal({ clientMessageId: `remote-${COMMAND_ID}`, ignoreMentionRouting: true });
            expect(post.rest).to.have.length(8);
            expect(reported(fake.sent)).to.deep.equal([{ id: COMMAND_ID, outcome: 'accepted' }]);
        });

        it('runs once for a repeated command id, and answers the repeat from memory', async () => {
            fake.service.handleCommands([command()], Date.now());
            await settle();
            fake.service.handleCommands([command()], Date.now());
            await settle();
            expect(fake.posted).to.have.length(1);
            expect(reported(fake.sent)).to.deep.equal([{ id: COMMAND_ID, outcome: 'accepted' }, { id: COMMAND_ID, outcome: 'accepted' }]);
        });

        it('is not posted again when the store already holds it (after a restart): the same answer, nothing new', async () => {
            fake.conversations.set(CONVERSATION_ID, conversation({
                messages: [{ id: 'm', role: 'user', content: 'please continue', createdAt: 1, clientMessageId: `remote-${COMMAND_ID}` }] as QaapAgentConversation['messages'],
            }));
            fake.service.handleCommands([command()], Date.now());
            await settle();
            expect(fake.posted).to.be.empty;
            expect(reported(fake.sent)).to.deep.equal([{ id: COMMAND_ID, outcome: 'accepted' }]);
        });

        it('runs in the order of seq for one conversation, whatever the order of the poll', async () => {
            fake.service.handleCommands([command({ id: 'second', seq: 2, message: 'second' }), command({ id: 'first', seq: 1, message: 'first' })], Date.now());
            await settle();
            expect(fake.posted.map(post => post.text)).to.deep.equal(['first', 'second']);
        });

        it('records the marker\'s last message time once, when the message is new', async () => {
            fake.service.handleCommands([command()], Date.now());
            await settle();
            expect(fake.conversations.get(CONVERSATION_ID)?.remoteControl?.lastMessageAt).to.equal(Date.now());
        });
    });

    describe('a stop', () => {
        it('stops the conversation and answers stopped; stopping an idle conversation is a no-op stopped', async () => {
            fake.service.handleCommands([command({ id: 'stop-1', seq: 1, kind: 'stop', message: undefined })], Date.now());
            await settle();
            expect(fake.cancelled).to.deep.equal([CONVERSATION_ID]);
            expect(reported(fake.sent)).to.deep.equal([{ id: 'stop-1', outcome: 'stopped' }]);
        });

        it('is refused, with no cancel, while the computer is not accepting', async () => {
            fake.accepting = false;
            fake.service.handleCommands([command({ id: 'stop-2', kind: 'stop', message: undefined })], Date.now());
            await settle();
            expect(fake.cancelled).to.be.empty;
            expect(reported(fake.sent)).to.deep.equal([{ id: 'stop-2', outcome: 'refused', reason: 'declined' }]);
        });
    });

    it('tells the publisher when a command was applied, and not when it was refused', async () => {
        const applied: string[] = [];
        fake.service.onDidApply(id => applied.push(id));
        fake.service.handleCommands([command({ id: 'ok' }), command({ id: 'bad', seq: 2, epoch: 1 })], Date.now());
        await settle();
        expect(applied).to.deep.equal([CONVERSATION_ID]);
    });
});
