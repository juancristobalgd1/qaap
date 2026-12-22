// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { Emitter, type Event } from '@theia/core/lib/common/event';
import {
    isQaapRemoteMessageText,
    QAAP_HANDOFF_DEVICE_RESULTS_PATH,
    QAAP_REMOTE_PC_MESSAGES_PER_MINUTE,
    QAAP_REMOTE_POLL_MAX_AGE_MS,
    QAAP_REMOTE_RESULT_CACHE_MAX,
    type QaapRemoteCommand,
    type QaapRemoteDeviceResult,
    type QaapRemoteRefusalReason,
} from '@theia/qaap-adapters/lib/common/qaap-remote-control-protocol';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAutoCloudHandoffSettingsStore } from './qaap-auto-cloud-handoff-settings-store';
import { QaapCloudHandoffTransport } from './qaap-cloud-handoff-transport';
import { SHELL_AGENT_ID } from './qaap-agent-task-runner-constants';

/** Waits before each try of a `device-results` report: now, 1 s later, 3 s after the start. */
const RESULT_TRY_WAITS_MS: readonly number[] = [0, 1_000, 2_000];
const RESULT_TIMEOUT_MS = 15_000;
/** The window the per-conversation message limit counts in. */
const MESSAGE_WINDOW_MS = 60_000;

/** The client message id a remote message is saved with: a duplicate command (after a restart too) is dropped by the store. */
export function qaapRemoteClientMessageId(commandId: string): string {
    return `remote-${commandId}`;
}

function refused(id: string, reason: QaapRemoteRefusalReason): QaapRemoteDeviceResult {
    return { id, outcome: 'refused', reason };
}

/**
 * The conversation without the computer's remote-control marker: a manual bring-back, a manual move to the cloud or an
 * unlink ends the phone's control of it. The automatic sleep handoff keeps the marker (it is a top-level field).
 */
export function withoutRemoteControl(conv: QaapAgentConversation): QaapAgentConversation {
    const { remoteControl: _remoteControl, ...rest } = conv;
    return rest;
}

/**
 * The computer's side of the phone's commands (`doc/qaap-remote-live-control` §2.4, §3.3). The control plane is not trusted: every
 * command is checked here against this computer's own switch, marker, lease and epoch before it runs, and a remote message runs with
 * the conversation's own settings (no agent, model, approval or attachment from the phone).
 */
@injectable()
export class QaapRemoteControlService {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapAutoCloudHandoffSettingsStore)
    protected readonly settings: QaapAutoCloudHandoffSettingsStore;

    @inject(QaapCloudHandoffTransport)
    protected readonly transport: QaapCloudHandoffTransport;

    /** Answers by command id: a duplicate is answered from here and never runs again. */
    protected readonly results = new Map<string, QaapRemoteDeviceResult>();
    /** Command ids being settled now. */
    protected readonly pending = new Set<string>();
    /** One chain per conversation: its commands run in `seq` order. */
    protected readonly chains = new Map<string, Promise<void>>();
    /** Times of the messages a conversation accepted, for the last minute. */
    protected readonly messageTimes = new Map<string, number[]>();

    protected readonly appliedEmitter = new Emitter<string>();
    /** A command was accepted or stopped for this conversation; the live publisher pushes its new state at once. */
    readonly onDidApply: Event<string> = this.appliedEmitter.event;

    protected log(message: string): void {
        console.info(`[qaap-remote-control] ${message}`);
    }

    /**
     * Whether this computer accepts remote control right now: the switch "Accept tasks from my other devices", read fresh. A failed
     * read means off.
     */
    isAccepting(): boolean {
        try {
            return this.settings.get().acceptRemoteTasks === true;
        } catch {
            return false;
        }
    }

    /**
     * Why a remote command may not reach this conversation, checked in the order of the design: switch, existence, marker, lease,
     * epoch. `undefined` means it may. `epoch` is compared when given (a command carries the epoch the cloud authorized).
     */
    controlRefusal(conv: QaapAgentConversation | undefined, epoch?: number): QaapRemoteRefusalReason | undefined {
        if (!this.isAccepting()) {
            return 'declined';
        }
        if (!conv) {
            return 'not_here';
        }
        const handoff = conv.handoff;
        if (!conv.remoteControl || !handoff) {
            return 'not_controllable';
        }
        if (handoff.state !== 'local' || handoff.arriving) {
            return 'moving';
        }
        if (epoch !== undefined && handoff.epoch !== epoch) {
            return 'stale_epoch';
        }
        return undefined;
    }

    /** True when {@link controlRefusal} allows the conversation (optionally at this epoch). */
    isControllableHere(conv: QaapAgentConversation | undefined, epoch?: number): boolean {
        return this.controlRefusal(conv, epoch) === undefined;
    }

    /**
     * Takes one poll's commands. A poll whose answer came more than {@link QAAP_REMOTE_POLL_MAX_AGE_MS} after it started sat through a
     * sleep: its commands are ignored and nothing is reported. Each command runs after the ones before it for the same conversation.
     */
    handleCommands(commands: readonly QaapRemoteCommand[], pollStartedAt: number): void {
        if (commands.length === 0) {
            return;
        }
        if (Date.now() - pollStartedAt > QAAP_REMOTE_POLL_MAX_AGE_MS) {
            this.log(`ignored ${commands.length} command(s): the poll sat through a sleep`);
            return;
        }
        for (const command of [...commands].sort((left, right) => left.seq - right.seq)) {
            if (this.pending.has(command.id)) {
                continue;
            }
            const known = this.results.get(command.id);
            if (known) {
                void this.report([known]);
                continue;
            }
            this.pending.add(command.id);
            const deadline = Date.now() + command.expiresInMs;
            const conversationId = command.conversationId;
            const previous = this.chains.get(conversationId) ?? Promise.resolve();
            const next = previous.then(() => this.settle(command, deadline));
            this.chains.set(conversationId, next);
            void next.then(() => {
                if (this.chains.get(conversationId) === next) {
                    this.chains.delete(conversationId);
                }
            });
        }
    }

    /** Runs one command, remembers its answer, reports it and tells the publisher. Never throws. */
    protected async settle(command: QaapRemoteCommand, deadline: number): Promise<void> {
        let result: QaapRemoteDeviceResult;
        try {
            result = this.execute(command, deadline);
        } catch (error) {
            this.log(`command ${command.id} failed: ${error instanceof Error ? error.name : 'error'}`);
            result = refused(command.id, 'failed');
        }
        this.pending.delete(command.id);
        this.remember(result);
        this.log(`command ${command.id} (${command.kind}): ${result.outcome}${result.reason ? ` ${result.reason}` : ''}`);
        if (result.outcome !== 'refused') {
            this.appliedEmitter.fire(command.conversationId);
        }
        void this.report([result]);
    }

    /** The checks of the design, right before the command runs. The message text is never logged. */
    protected execute(command: QaapRemoteCommand, deadline: number): QaapRemoteDeviceResult {
        if (Date.now() > deadline) {
            return refused(command.id, 'expired');
        }
        const conv = this.store.get(command.conversationId);
        const refusal = this.controlRefusal(conv, command.epoch);
        if (refusal !== undefined || !conv) {
            return refused(command.id, refusal ?? 'not_here');
        }
        if (command.kind === 'stop') {
            // Session-wide and a no-op when idle: "stop whatever runs now".
            this.store.cancel(conv.id);
            return { id: command.id, outcome: 'stopped' };
        }
        return this.sendMessage(command, conv);
    }

    /** A follow-up message: queued like any other, with the conversation's own settings and no mention routing. */
    protected sendMessage(command: QaapRemoteCommand, conv: QaapAgentConversation): QaapRemoteDeviceResult {
        const text = command.message;
        if (!isQaapRemoteMessageText(text)) {
            return refused(command.id, 'failed');
        }
        const clientMessageId = qaapRemoteClientMessageId(command.id);
        if (this.hasMessage(conv, clientMessageId)) {
            // Already accepted (a repeat after a restart): the same answer, nothing new.
            return { id: command.id, outcome: 'accepted' };
        }
        if (conv.agentId === SHELL_AGENT_ID) {
            // The shell harness would run the text as a command line.
            return refused(command.id, 'not_controllable');
        }
        if (!this.takeMessageSlot(conv.id)) {
            return refused(command.id, 'rate_limited');
        }
        try {
            // No agent, model, approval, mode, attachment or plugin: the conversation keeps its own. Default queue delivery.
            this.store.postUserMessage(conv.id, text, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                { clientMessageId, ignoreMentionRouting: true });
        } catch (error) {
            return refused(command.id, error instanceof Error && error.message === 'Conversation not found.' ? 'not_here' : 'failed');
        }
        this.noteLastMessage(conv.id);
        return { id: command.id, outcome: 'accepted' };
    }

    protected hasMessage(conv: QaapAgentConversation, clientMessageId: string): boolean {
        return conv.messages.some(message => message.clientMessageId === clientMessageId)
            || (conv.pendingUserMessages ?? []).some(message => message.clientMessageId === clientMessageId);
    }

    /** A sliding minute of accepted messages per conversation. */
    protected takeMessageSlot(conversationId: string): boolean {
        const now = Date.now();
        const recent = (this.messageTimes.get(conversationId) ?? []).filter(time => now - time < MESSAGE_WINDOW_MS);
        if (recent.length >= QAAP_REMOTE_PC_MESSAGES_PER_MINUTE) {
            this.messageTimes.set(conversationId, recent);
            return false;
        }
        recent.push(now);
        this.messageTimes.set(conversationId, recent);
        return true;
    }

    /** The marker's `lastMessageAt`: the computer's toast says so once per message. */
    protected noteLastMessage(conversationId: string): void {
        this.store.updateHandoffConversation(conversationId, current => current.remoteControl
            ? { ...current, remoteControl: { ...current.remoteControl, lastMessageAt: Date.now() } }
            : current);
    }

    protected remember(result: QaapRemoteDeviceResult): void {
        this.results.delete(result.id);
        this.results.set(result.id, result);
        while (this.results.size > QAAP_REMOTE_RESULT_CACHE_MAX) {
            const { value } = this.results.keys().next();
            if (value === undefined) {
                break;
            }
            this.results.delete(value);
        }
    }

    /**
     * Sends the answers to the cloud: three tries (now, 1 s, 3 s). A lost answer is not a problem for the phone: the cloud redelivers
     * the command, and the answer is then sent again from memory.
     */
    protected async report(results: readonly QaapRemoteDeviceResult[]): Promise<void> {
        const body = Buffer.from(JSON.stringify({ results }), 'utf8');
        for (const wait of RESULT_TRY_WAITS_MS) {
            if (wait > 0) {
                await new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, wait);
                    timer.unref?.();
                });
            }
            try {
                const response = await this.transport.send({
                    method: 'POST', path: QAAP_HANDOFF_DEVICE_RESULTS_PATH, contentType: 'application/json', body, timeoutMs: RESULT_TIMEOUT_MS,
                });
                if (response.status === 200 || response.status === 204) {
                    return;
                }
            } catch {
                // Tried again on the next wait.
            }
        }
        this.log(`could not report ${results.length} answer(s)`);
    }
}
