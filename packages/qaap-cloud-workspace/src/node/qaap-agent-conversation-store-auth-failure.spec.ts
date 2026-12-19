// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { QaapAgentConversation, QaapAgentMessage } from '../common/qaap-agent-conversation';
import { QaapAgentConversationSseBatcher } from '../common/qaap-agent-conversation-sse-batcher';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { agentVisibleLog, filterPostAgentPhaseChunk } from './qaap-agent-conversation-store-helpers';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';

class TestTaskRunner extends QaapAgentTaskRunner {
    logByTaskId = new Map<string, string>();

    override create(): QaapAgentTask {
        return { id: 'task-auth', state: 'running' } as unknown as QaapAgentTask;
    }

    override async detail(id: string): Promise<import('../common/qaap-agent-task').QaapAgentTaskDetail | undefined> {
        const log = this.logByTaskId.get(id);
        if (log === undefined) {
            return undefined;
        }
        return {
            id,
            title: 'auth',
            command: 'claude -p hi',
            cwd: '/tmp/repo',
            state: 'completed',
            createdAt: 1,
            log,
        } as import('../common/qaap-agent-task').QaapAgentTaskDetail;
    }

    public override async persist(): Promise<void> { /* no-op */ }
}

class TestConversationStore extends QaapAgentConversationStore {

    override async persist(): Promise<void> { /* no-op */ }
    override async restoreFromDisk(): Promise<void> { /* no-op */ }
    override startTurnWatchdog(): void { /* no-op */ }
    override captureGitSha(): string | undefined { return undefined; }
    override async captureCheckpoint(): Promise<undefined> { return undefined; }
    override fireAgentMessageWireUpdate(): void { /* no-op */ }

    configureForTest(taskRunner: QaapAgentTaskRunner): void {
        (this as unknown as { sseBatcher: QaapAgentConversationSseBatcher }).sseBatcher =
            new QaapAgentConversationSseBatcher(() => undefined);
        (this as unknown as { taskRunner: QaapAgentTaskRunner }).taskRunner = taskRunner;
    }

    seed(conv: QaapAgentConversation): void {
        (this as unknown as { conversations: Map<string, QaapAgentConversation> }).conversations.set(conv.id, conv);
    }

    exposeResolveCompletedTurnAuthFailureReason(log: string | undefined, agentId?: string): string | undefined {
        return (this as unknown as {
            resolveCompletedTurnAuthFailureReason: (l: string | undefined, a?: string) => string | undefined;
        }).resolveCompletedTurnAuthFailureReason(log, agentId);
    }

    async settleRun(taskId: string, task: QaapAgentTask): Promise<void> {
        const ref = (this as unknown as {
            taskToConversation: Map<string, {
                conversationId: string;
                userMessageId: string;
                turnAgentId: string;
                agentMessageId?: string;
            }>;
        }).taskToConversation.get(taskId)!;
        await (this as unknown as {
            applyTaskOutcome: (r: unknown, t: QaapAgentTask) => Promise<void>;
        }).applyTaskOutcome(ref, task);
    }

    getConversation(id: string): QaapAgentConversation | undefined {
        return (this as unknown as { conversations: Map<string, QaapAgentConversation> }).conversations.get(id);
    }
}

function authFailureFixtureLog(): string {
    return fs.readFileSync(
        path.resolve(__dirname, '../../test-resources/qaap-research-agent-turn-auth-failure.jsonl'),
        'utf8',
    );
}

describe('QaapAgentConversationStore completed-turn auth failure', () => {

    it('resolveCompletedTurnAuthFailureReason detects stream-json OAuth expiry (exit 0)', () => {
        const store = new TestConversationStore();
        const reason = store.exposeResolveCompletedTurnAuthFailureReason(authFailureFixtureLog());
        expect(reason).to.be.a('string');
        expect(reason).to.match(/sign in/i);
        expect(reason).to.not.match(/API key/i);
    });

    it('turns a Codex 401 for a rejected API key into the sign-in failure, not a raw reply', () => {
        const store = new TestConversationStore();
        const log = [
            '{"type":"thread.started","thread_id":"t1"}',
            '{"type":"turn.started"}',
            '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Incorrect API key provided: sk-proj-***dUA"}}',
        ].join('\n');
        const reason = store.exposeResolveCompletedTurnAuthFailureReason(log, 'codex');
        expect(reason).to.match(/needs you to sign in/i);
        expect(reason).to.not.match(/401|sk-proj|API key/i);
    });

    it('fails a Codex turn whose only output is a usage-limit JSON error event (exit 0, no turn.failed)', () => {
        const store = new TestConversationStore();
        const log = [
            '{"type":"thread.started","thread_id":"t1"}',
            '{"type":"turn.started"}',
            '{"type":"error","message":"You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at Dec 23rd, 2026 12:24 AM."}',
            '',
            '[qaap] The agent reported: You’ve hit your usage limit.',
        ].join('\n');
        expect(store.exposeResolveCompletedTurnAuthFailureReason(log, 'codex')).to.be.a('string');
    });

    it('resolveCompletedTurnAuthFailureReason ignores ordinary successful logs', () => {
        const store = new TestConversationStore();
        expect(store.exposeResolveCompletedTurnAuthFailureReason('Edited src/app.ts and ran tests.')).to.equal(undefined);
        expect(store.exposeResolveCompletedTurnAuthFailureReason('')).to.equal(undefined);
    });

    it('resolveCompletedTurnAuthFailureReason ignores a reviewer or verification failure appended after a delivered turn', () => {
        const store = new TestConversationStore();
        // The agent CLI finished cleanly; the post-agent phases then append their own output to the
        // same task log. A reviewer CLI that rejects its key must not turn the delivered turn into a
        // sign-in failure (the turn stays completed, the review is merely inconclusive).
        const agentOutput = '{"type":"result","subtype":"success","is_error":false,"result":"Listo."}';
        const log = [
            agentOutput,
            '',
            '[qaap] Verifying: npm run lint',
            '  12:3  error  Unexpected any  @typescript-eslint/no-explicit-any',
            '[qaap] High-risk change — starting independent codex review.',
            '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Incorrect API key provided"}}',
            '[qaap] Skipping reviewer qaiq: QAIQ turn refused before spawn: no OpenRouter API key.',
        ].join('\n');
        expect(store.exposeResolveCompletedTurnAuthFailureReason(log, 'qaiq')).to.equal(undefined);
    });

    it('resolveCompletedTurnAuthFailureReason still fails an agent CLI auth error printed before the post-agent phases', () => {
        const store = new TestConversationStore();
        const log = [
            '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Incorrect API key provided"}}',
            '[qaap] Verifying: npm run lint',
        ].join('\n');
        const reason = store.exposeResolveCompletedTurnAuthFailureReason(log, 'codex');
        expect(reason).to.match(/needs you to sign in/i);
    });

    it('agentVisibleLog keeps the full log when no post-agent phase header exists', () => {
        const log = 'plain agent reply\nwith two lines';
        expect(agentVisibleLog(log)).to.equal(log);
    });

    it('agentVisibleLog drops reviewer and verification output but keeps a self-verification fix attempt', () => {
        const log = [
            'Listo, cambié Hero.tsx.',
            '[qaap] Verifying: npm run lint',
            '  12:3  error  Unexpected any',
            '[qaap] Verification failed. Starting codex fix attempt 1/2.',
            'Corregí el tipo.',
            '[qaap] High-risk change — starting independent codex review.',
            'I\'ll review this change adversarially.',
        ].join('\n');
        expect(agentVisibleLog(log)).to.equal([
            'Listo, cambié Hero.tsx.',
            '[qaap] Verification failed. Starting codex fix attempt 1/2.',
            'Corregí el tipo.',
        ].join('\n'));
    });

    it('filterPostAgentPhaseChunk keeps the live reply free of the reviewer, chunk by chunk', () => {
        let state = false;
        const live: string[] = [];
        for (const chunk of [
            '{"type":"text","text":"Created README.md"}\n',
            '\n[qaap] High-risk change — starting independent opencode review.\n',
            '{"type":"text","text":"pass — code review finds no defect"}\n',
            '@@QAAP:VERDICT@@ pass no concrete defect found in review.\n',
        ]) {
            const result = filterPostAgentPhaseChunk(chunk, state);
            state = result.inPostAgentPhase;
            live.push(result.text);
        }
        expect(state).to.equal(true);
        expect(live.join('')).to.contain('Created README.md');
        expect(live.join('')).to.not.contain('pass');
        expect(filterPostAgentPhaseChunk('[qaap] Verification failed. Starting codex fix attempt 1/2.\nFixed it.', true))
            .to.deep.equal({ text: '[qaap] Verification failed. Starting codex fix attempt 1/2.\nFixed it.', inPostAgentPhase: false });
    });

    it('resolveCompletedTurnAuthFailureReason ignores a successful turn that merely describes auth code (no structured error)', () => {
        const store = new TestConversationStore();
        // A clean exit whose plain-text stdout trips EVERY broad session pattern
        // ("OAuth session", "not logged in", "user_code", "verification_uri") while
        // touching src/auth/login.ts — but the CLI never emitted an `is_error:true`
        // result envelope and there is no real device-code prompt. This is the false
        // positive: the old code reclassified it to a "Sign in required" card.
        const successLog = [
            'I implemented the OAuth session middleware in src/auth/login.ts.',
            'Added a guard: if the request is not logged in, redirect to the verification_uri.',
            'The device flow now stores the user_code and polls until the session is authorized.',
            'Ran the test suite: all green. Build passes.',
        ].join('\n');
        expect(store.exposeResolveCompletedTurnAuthFailureReason(successLog)).to.equal(undefined);
    });

    it('resolveCompletedTurnAuthFailureReason ignores a successful turn that echoes a bare auth-host URL (no one-time code, no structured error)', () => {
        const store = new TestConversationStore();
        // Even a real https auth-host link in prose is not enough on a clean exit: a
        // genuine device-code prompt always pairs the URL with a one-time code.
        const successLog = [
            'To enable OAuth, direct users to https://auth.openai.com/authorize in the browser.',
            'Documented the login flow in src/auth/login.ts. Tests pass.',
        ].join('\n');
        expect(store.exposeResolveCompletedTurnAuthFailureReason(successLog)).to.equal(undefined);
    });

    it('resolveCompletedTurnAuthFailureReason still fails a real plain-text device-code login prompt (URL + code, exit 0)', () => {
        const store = new TestConversationStore();
        // A plain-text CLI (no stream-json) that printed an actual device-code block and
        // exited 0 having done nothing must still open the Sign-in card.
        const deviceCodeLog = [
            'Please sign in to continue.',
            'Open https://auth.openai.com/device and enter code: WDJB-MJHT',
        ].join('\n');
        const reason = store.exposeResolveCompletedTurnAuthFailureReason(deviceCodeLog);
        expect(reason).to.be.a('string');
        expect(reason).to.match(/sign in/i);
    });

    it('resolveCompletedTurnAuthFailureReason detects plain-text Antigravity quota (exit 0)', () => {
        const store = new TestConversationStore();
        const reason = store.exposeResolveCompletedTurnAuthFailureReason(
            'Error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54h16m14s.',
        );
        expect(reason).to.be.a('string');
        expect(reason).to.match(/Individual quota reached/i);
        expect(reason).to.match(/Resets in/i);
    });

    it('a successful short OpenCode turn is not a quota failure when its session-title request hit the free quota (exit 0)', () => {
        const store = new TestConversationStore();
        // The main turn streamed its answer; the `small=true` title request then failed on the free tier
        // and OpenCode logged it. The delivered turn must stay delivered.
        const log = [
            '{"type":"step_start","part":{"type":"step-start"}}',
            '{"type":"text","part":{"type":"text","text":"Hola. ¿En qué puedo ayudarte?"}}',
            '{"type":"step_finish","part":{"reason":"stop","cost":0}}',
            'ERROR 2026-10-24T10:00:02 +1ms service=session.processor level=ERROR run=9e2e9059 message="stream error" providerID=opencode modelID=big-pickle session.id=ses_1 small=true agent=title mode=primary error.error="AI_APICallError: Failed after 3 attempts. Last error: Free usage limit reached."',
        ].join('\n');
        expect(store.exposeResolveCompletedTurnAuthFailureReason(log, 'opencode')).to.equal(undefined);
    });

    it('a successful short turn whose reply mentions a quota or billing is not a quota failure (exit 0)', () => {
        const store = new TestConversationStore();
        expect(store.exposeResolveCompletedTurnAuthFailureReason(
            'Hola. Te explico cómo funciona el quota del plan de facturación (billing) en Airwallex.',
            'opencode',
        )).to.equal(undefined);
    });

    it('a main-turn OpenCode stream quota error on a clean exit still reports quota', () => {
        const store = new TestConversationStore();
        const reason = store.exposeResolveCompletedTurnAuthFailureReason(
            'ERROR 2026-10-24T10:00:00 +5ms service=session.processor level=ERROR run=9e2e9059 message="stream error" providerID=opencode modelID=big-pickle session.id=ses_1 small=false agent=build mode=primary error.error="AI_APICallError: Free usage limit reached. Subscribe to OpenCode Go to keep going: https://opencode.ai/go"',
            'opencode',
        );
        expect(reason).to.be.a('string');
        expect(reason).to.match(/quota|usage limit/i);
    });

    it('applyTaskOutcome marks completed auth failures as failed with Sign-in copy', async () => {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);

        const userMessage: QaapAgentMessage = {
            id: 'user-1',
            role: 'user',
            content: 'hi',
            createdAt: 1,
            taskId: 'task-auth',
            turnAgentId: 'claude',
        };
        const agentMessage: QaapAgentMessage = {
            id: 'agent-1',
            role: 'agent',
            content: '',
            createdAt: 2,
            runUserMessageId: 'user-1',
            runActive: true,
        };
        const conv: QaapAgentConversation = {
            id: 'conv-auth',
            cwd: '/tmp/repo',
            agentId: 'claude',
            title: 'Auth',
            status: 'streaming',
            createdAt: 1,
            updatedAt: 2,
            messages: [userMessage, agentMessage],
        };
        store.seed(conv);
        (store as unknown as {
            taskToConversation: Map<string, {
                conversationId: string;
                userMessageId: string;
                turnAgentId: string;
                agentMessageId?: string;
            }>;
        }).taskToConversation.set('task-auth', {
            conversationId: 'conv-auth',
            userMessageId: 'user-1',
            turnAgentId: 'claude',
            agentMessageId: 'agent-1',
        });
        runner.logByTaskId.set('task-auth', authFailureFixtureLog());

        await store.settleRun('task-auth', {
            id: 'task-auth',
            state: 'completed',
            exitCode: 0,
        } as unknown as QaapAgentTask);

        const settled = store.getConversation('conv-auth');
        expect(settled?.status).to.equal('failed');
        const agent = settled?.messages.find(message => message.id === 'agent-1');
        expect(agent?.error).to.match(/sign in/i);
        expect(agent?.content).to.match(/Failed to authenticate|OAuth session/i);
    });

    it('applyTaskOutcome keeps the independent reviewer text out of the settled agent reply', async () => {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);

        const userMessage: QaapAgentMessage = {
            id: 'user-r',
            role: 'user',
            content: 'Levanta la app',
            createdAt: 1,
            taskId: 'task-review',
            turnAgentId: 'opencode',
        };
        const agentMessage: QaapAgentMessage = {
            id: 'agent-r',
            role: 'agent',
            content: '',
            createdAt: 2,
            runUserMessageId: 'user-r',
            runActive: true,
        };
        store.seed({
            id: 'conv-review',
            cwd: '/tmp/repo',
            agentId: 'opencode',
            title: 'Review',
            status: 'streaming',
            createdAt: 1,
            updatedAt: 2,
            messages: [userMessage, agentMessage],
        } as QaapAgentConversation);
        (store as unknown as {
            taskToConversation: Map<string, { conversationId: string; userMessageId: string; turnAgentId: string; agentMessageId?: string }>;
        }).taskToConversation.set('task-review', {
            conversationId: 'conv-review',
            userMessageId: 'user-r',
            turnAgentId: 'opencode',
            agentMessageId: 'agent-r',
        });
        runner.logByTaskId.set('task-review', [
            'Listo, la app está en marcha.',
            '[qaap] Verifying: npm run lint',
            '  12:3  error  Unexpected any',
            '[qaap] High-risk change — starting independent codex review.',
            'I\'ll review this change adversarially.',
        ].join('\n'));

        await store.settleRun('task-review', {
            id: 'task-review',
            state: 'completed',
            exitCode: 0,
        } as unknown as QaapAgentTask);

        const settled = store.getConversation('conv-review');
        expect(settled?.status).to.not.equal('failed');
        const agent = settled?.messages.find(message => message.id === 'agent-r');
        expect(agent?.error).to.equal(undefined);
        expect(agent?.content).to.contain('Listo, la app');
        expect(agent?.content).to.not.contain('adversarially');
        expect(agent?.content).to.not.contain('[qaap]');
    });

    it('applyTaskOutcome marks completed quota failures as failed with Quota dialog copy', async () => {
        const runner = new TestTaskRunner();
        const store = new TestConversationStore();
        store.configureForTest(runner);

        const userMessage: QaapAgentMessage = {
            id: 'user-1',
            role: 'user',
            content: 'Find and fix a bug',
            createdAt: 1,
            taskId: 'task-quota',
            turnAgentId: 'antigravity',
        };
        const agentMessage: QaapAgentMessage = {
            id: 'agent-1',
            role: 'agent',
            content: '',
            createdAt: 2,
            runUserMessageId: 'user-1',
            runActive: true,
        };
        const conv: QaapAgentConversation = {
            id: 'conv-quota',
            cwd: '/tmp/repo',
            agentId: 'antigravity',
            title: 'Quota',
            status: 'streaming',
            createdAt: 1,
            updatedAt: 2,
            messages: [userMessage, agentMessage],
        };
        store.seed(conv);
        (store as unknown as {
            taskToConversation: Map<string, {
                conversationId: string;
                userMessageId: string;
                turnAgentId: string;
                agentMessageId?: string;
            }>;
        }).taskToConversation.set('task-quota', {
            conversationId: 'conv-quota',
            userMessageId: 'user-1',
            turnAgentId: 'antigravity',
            agentMessageId: 'agent-1',
        });
        runner.logByTaskId.set(
            'task-quota',
            'Error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 54h16m14s.',
        );

        await store.settleRun('task-quota', {
            id: 'task-quota',
            state: 'completed',
            exitCode: 0,
        } as unknown as QaapAgentTask);

        const settled = store.getConversation('conv-quota');
        expect(settled?.status).to.equal('failed');
        const agent = settled?.messages.find(message => message.id === 'agent-1');
        expect(agent?.error).to.match(/Individual quota reached|quota/i);
    });
});
