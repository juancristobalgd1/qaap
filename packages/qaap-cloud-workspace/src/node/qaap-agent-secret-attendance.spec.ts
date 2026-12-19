// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { isQaapSecretPersonTurn, qaapSecretAttendedParentTaskId } from '../common/qaap-agent-secret-attendance';
import { qaapSecretAttendanceFor } from './qaap-agent-conversation-store-helpers2';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapAgentDelegationService } from './qaap-agent-delegation-service';
import { QaapAgentSecretEndpoint } from './qaap-agent-secret-endpoint';
import { QaapAgentSecretService } from './qaap-agent-secret-service';

/**
 * Attendance of a delegated helper for `request_secret`: the runner's toolset gate, the delegation service's decision
 * when it creates or follows up a helper, and the live flag the endpoint wires to the conversation store. The
 * collaborators are stubbed; the decisions under test are the methods' own.
 */
describe('request_secret attendance of delegated helpers', () => {

    describe('runner toolset gate (wantsAgentSecretTools)', () => {
        function gate(task: Record<string, unknown>): boolean {
            const runner = Object.create(QaapAgentTaskRunner.prototype) as { wantsAgentTerminalTools: () => boolean; wantsAgentSecretTools: (task: unknown) => boolean };
            runner.wantsAgentTerminalTools = (): boolean => true;
            return runner.wantsAgentSecretTools({ id: 't', ownerLogin: 'alice', cwd: '/repo', ...task });
        }

        it('gives the toolset to an attended parent turn and to a helper attended through a parent', () => {
            expect(gate({ startedByPerson: true })).to.equal(true);
            expect(gate({ delegationRole: 'child', secretAttendedViaParentTaskId: 'p1' })).to.equal(true);
        });

        it('never gives it to an unattended helper, to an unattended routine, or to a read-only turn', () => {
            expect(gate({ delegationRole: 'child' })).to.equal(false);
            // A helper is a helper even when a person flag sits on it: only its parent attends it, never the flag alone.
            expect(gate({ delegationRole: 'child', startedByPerson: true })).to.equal(false);
            expect(gate({})).to.equal(false);
            expect(gate({ startedByPerson: true, readOnlyWorkspace: true })).to.equal(false);
            expect(gate({ delegationRole: 'child', secretAttendedViaParentTaskId: 'p1', readOnlyWorkspace: true })).to.equal(false);
        });
    });

    describe('attendance a turn carries (qaapSecretAttendanceFor)', () => {
        const delegationEnv = 'QAAP_AGENT_DELEGATION';
        let previous: string | undefined;
        before(() => {
            previous = process.env[delegationEnv];
            process.env[delegationEnv] = '1';
        });
        after(() => {
            if (previous === undefined) {
                delete process.env[delegationEnv];
            } else {
                process.env[delegationEnv] = previous;
            }
        });

        /** A helper conversation whose delegation record was set while parent task `p1` was attended; first message `u1`. */
        const helper = {
            id: 'c2',
            parentConversationId: 'c1',
            delegation: { secretAttendedViaParentTaskId: 'p1' },
            messages: [{ id: 'u1', role: 'user' }],
        } as unknown as QaapAgentConversation;

        it('carries the parent attendance into the delegated child turn only', () => {
            expect(qaapSecretAttendanceFor(helper, 'u1')).to.deep.equal({ secretAttendedViaParentTaskId: 'p1' });
        });

        it('never carries it into a person\'s turn in the helper conversation', () => {
            expect(qaapSecretAttendanceFor(helper, 'u2')).to.deep.equal({});
            expect(qaapSecretAttendanceFor(helper, undefined)).to.deep.equal({});
        });

        it('carries nothing while the delegation feature is off', () => {
            delete process.env[delegationEnv];
            try {
                expect(qaapSecretAttendanceFor(helper, 'u1')).to.deep.equal({});
            } finally {
                process.env[delegationEnv] = '1';
            }
        });
    });

    describe('top-level person turns (qaap-agent-secret-attendance)', () => {
        it('a person\'s turn is top-level unless it is a delegation child', () => {
            expect(isQaapSecretPersonTurn({ startedByPerson: true })).to.equal(true);
            expect(isQaapSecretPersonTurn({ startedByPerson: true, delegationRole: 'parent' })).to.equal(true);
            expect(isQaapSecretPersonTurn({ startedByPerson: true, delegationRole: 'child' })).to.equal(false);
            expect(isQaapSecretPersonTurn({ delegationRole: 'child' })).to.equal(false);
        });

        it('a top-level person turn never reads a parent attendance', () => {
            expect(qaapSecretAttendedParentTaskId({ startedByPerson: true, secretAttendedViaParentTaskId: 'p1' })).to.equal(undefined);
            expect(qaapSecretAttendedParentTaskId({ delegationRole: 'child', secretAttendedViaParentTaskId: 'p1' })).to.equal('p1');
        });

        it('a person turn in a helper conversation gets the request tools without any parent', () => {
            const runner = Object.create(QaapAgentTaskRunner.prototype) as { wantsAgentTerminalTools: () => boolean; wantsAgentSecretTools: (task: unknown) => boolean };
            runner.wantsAgentTerminalTools = (): boolean => true;
            expect(runner.wantsAgentSecretTools({ id: 't', ownerLogin: 'alice', cwd: '/repo', startedByPerson: true, delegationRole: undefined })).to.equal(true);
        });
    });

    describe('flag-only secret_pending event (noteSecretRequestPending)', () => {
        function storeWith(events: unknown[], pendingIds: readonly string[]): QaapAgentConversationStore {
            const store = Object.create(QaapAgentConversationStore.prototype) as Record<string, unknown>;
            Object.assign(store, {
                conversations: new Map([['c1', { id: 'c1', cwd: '/repo' }]]),
                secretRequestPendingProvider: (id: string) => pendingIds.includes(id),
                fire: (event: unknown) => events.push(event),
            });
            return store as unknown as QaapAgentConversationStore;
        }

        it('fires secret_pending with the live flag, and never an updated event', () => {
            const events: unknown[] = [];
            storeWith(events, ['c1']).noteSecretRequestPending('c1');
            expect(events).to.deep.equal([{ type: 'secret_pending', conversationId: 'c1', cwd: '/repo', secretRequestPending: true }]);
        });

        it('reports the flag cleared once nothing waits, and fires nothing for an unknown conversation', () => {
            const events: unknown[] = [];
            const store = storeWith(events, []);
            store.noteSecretRequestPending('c1');
            store.noteSecretRequestPending('c-unknown');
            expect(events).to.deep.equal([{ type: 'secret_pending', conversationId: 'c1', cwd: '/repo', secretRequestPending: false }]);
        });
    });

    describe('delegation service decision (secretAttendedParentOf)', () => {
        function attendedBy(parentStartedByPerson: boolean | undefined, parentTaskId: string | undefined): string | undefined {
            const service = Object.create(QaapAgentDelegationService.prototype) as {
                store: { findTaskById: (id: string) => { startedByPerson?: boolean } | undefined };
                secretAttendedParentOf: (ctx: { parentTaskId?: string }) => string | undefined;
            };
            service.store = { findTaskById: (id: string) => (id === 'p1' ? { startedByPerson: parentStartedByPerson } : undefined) };
            return service.secretAttendedParentOf({ parentTaskId });
        }

        it('records the parent task only when a person started that parent task', () => {
            expect(attendedBy(true, 'p1')).to.equal('p1');
            expect(attendedBy(undefined, 'p1')).to.equal(undefined);
            expect(attendedBy(true, undefined)).to.equal(undefined);
            expect(attendedBy(true, 'p-unknown')).to.equal(undefined);
        });
    });

    describe('live flag wiring (QaapAgentSecretEndpoint.onStart)', () => {
        it('tells the conversation store about the helper and its parent when a request parks and ends', () => {
            const secrets = new QaapAgentSecretService();
            const noted: string[] = [];
            const endpoint = new QaapAgentSecretEndpoint();
            Object.assign(endpoint, {
                secrets,
                store: {
                    setSecretRequestPendingProvider: (provider: (id: string) => boolean): void => {
                        Object.assign(endpoint, { provider });
                    },
                    noteSecretRequestPending: (id: string): void => {
                        noted.push(id);
                    },
                },
            });
            endpoint.onStart();
            const started = secrets.start({ taskId: 't2', ownerLogin: 'alice', conversationId: 'c2', parentConversationId: 'c1', attendedViaTaskId: 't1' }, {
                label: 'Sudo', reason: 'install', timeoutSec: 300, single: true, fields: [{ name: 'value', label: 'Sudo', secret: true }],
            });
            expect(started.ok).to.equal(true);
            expect(noted).to.deep.equal(['c2', 'c1']);
            expect((endpoint as unknown as { provider: (id: string) => boolean }).provider('c1')).to.equal(true);
            if (started.ok) {
                secrets.cancel('alice', 't2', started.requestId);
            }
            expect(noted).to.deep.equal(['c2', 'c1', 'c2', 'c1']);
            expect((endpoint as unknown as { provider: (id: string) => boolean }).provider('c1')).to.equal(false);
            secrets.releaseTask('t1');
            secrets.releaseTask('t2');
        });
    });
});
