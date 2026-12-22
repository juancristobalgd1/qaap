// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapRemoteControlUiState } from '@theia/qaap-shared-core/lib/common/qaap-remote-control-ui-model';
import { MobileProjectsStickyComposerColumnUi, type MobileProjectsStickyComposerColumnHost } from './mobile-projects-sticky-composer-column-ui';
import type { MobileProjectsTranscriptStickyComposerUiContext } from './mobile-projects-transcript-sticky-composer-ui-context';

/**
 * A task that runs on a linked computer is run by the computer's harness, not by the cloud's. The composer must not show the
 * cloud harness's "not connected" hint or Connect badge, must not offer Steer while the computer runs a turn, and must not
 * let a cloud harness that is signed out, out of quota or on a paid model block a remote message. A conversation that is not
 * remote keeps all of these.
 */

const REMOTE: QaapRemoteControlUiState = { mode: 'live', deviceName: 'Studio Mac' };
const project = { id: 'p1', name: 'demo', uri: 'file:///p1' } as unknown as MobileProjectEntry;
const summary = { id: 'c1', cwd: '/tmp/demo', status: 'streaming' } as unknown as QaapAgentConversationSummaryDTO;

interface BuiltColumn {
    readonly column: HTMLElement;
    readonly input: HTMLTextAreaElement;
    readonly steerBtn: HTMLButtonElement;
    readonly sendBtn: HTMLButtonElement;
    readonly agentBtn: HTMLButtonElement;
    readonly refresh: () => void;
}

/** Builds the composer column for a task that is working; the cloud harness is signed out in every case. */
function buildColumn(remoteControlled: boolean, draft: string): BuiltColumn {
    let refreshSend: (() => void) | undefined;
    const host = {
        stickyComposerAgentsUi: {
            isAgentDisconnected: () => true,
            isAgentNotInstalled: () => false,
            resolveModelLabel: () => '',
            resolveStickyComposerAgentModel: () => undefined,
            warmModelLabels: () => undefined,
        },
    } as unknown as MobileProjectsStickyComposerColumnHost;
    const column = new MobileProjectsStickyComposerColumnUi(host).buildStickyComposerColumn({
        project,
        getContext: () => [],
        clearContext: () => undefined,
        removeContextItem: () => undefined,
        formatContextChip: () => ({ label: '', title: '' }),
        getDraft: () => draft,
        setDraft: () => undefined,
        onAttach: () => undefined,
        onOpenAgentSheet: () => undefined,
        onConnectAgent: () => undefined,
        resolveAgentLabel: () => 'Claude',
        resolveAgentId: () => 'claude',
        canSubmit: true,
        isAgentWorking: () => true,
        isRemoteControlled: () => remoteControlled,
        onSubmit: () => undefined,
        onSubmitInterrupt: () => undefined,
        onStop: () => undefined,
        onSendControlMounted: (refresh: () => void) => { refreshSend = refresh; },
    } as unknown as Parameters<MobileProjectsStickyComposerColumnUi['buildStickyComposerColumn']>[0]);
    const input = column.querySelector<HTMLTextAreaElement>('textarea.theia-mobile-projects-sticky-composer-input')!;
    const steerBtn = column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-steer')!;
    const sendBtn = column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-send')!;
    const agentBtn = column.querySelector<HTMLButtonElement>('.theia-mobile-projects-sticky-composer-agent')!;
    document.body.append(column);
    return { column, input, steerBtn, sendBtn, agentBtn, refresh: () => refreshSend?.() };
}

describe('remote conversations: the cloud harness does not gate the composer', () => {

    useSuiteJSDOM();

    beforeEach(() => {
        document.body.replaceChildren();
    });

    afterEach(() => {
        sinon.restore();
    });

    describe('harness hint and Connect badge', () => {
        it('remote: the "not connected" hint is not shown', () => {
            const { column } = buildColumn(true, '');
            expect(!!column.querySelector('.qaap-composer-harness-hint')).to.equal(false);
        });

        it('local: the "not connected" hint is shown with Sign in and Choose another model', () => {
            const { column } = buildColumn(false, '');
            const hint = column.querySelector('.qaap-composer-harness-hint');
            expect(hint?.querySelector('.qaap-composer-harness-hint-text')?.textContent).to.equal('Claude is not connected.');
            const actions = Array.from(hint?.querySelectorAll('button') ?? []).map(button => button.textContent);
            expect(actions).to.include('Sign in');
            expect(actions).to.include('Choose another model');
        });

        it('remote: the agent pill has no Connect badge', () => {
            const { agentBtn, column } = buildColumn(true, '');
            expect(agentBtn.classList.contains('theia-mod-disconnected')).to.equal(false);
            expect(!!column.querySelector('.theia-qaap-agent-disconnected-dot')).to.equal(false);
        });

        it('local: the agent pill shows the Connect badge', () => {
            const { agentBtn, column } = buildColumn(false, '');
            expect(agentBtn.classList.contains('theia-mod-disconnected')).to.equal(true);
            expect(!!column.querySelector('.theia-qaap-agent-disconnected-dot')).to.equal(true);
        });
    });

    describe('Steer and Send', () => {
        it('remote, working with text: Steer is hidden and Send is not labelled as a queue', () => {
            const built = buildColumn(true, 'Also add a test');
            built.refresh();
            expect(built.steerBtn.hidden).to.equal(true);
            expect(built.sendBtn.title).to.not.include('Queue');
        });

        it('local, working with text: Steer is shown and Send queues', () => {
            const built = buildColumn(false, 'Also add a test');
            built.refresh();
            expect(built.steerBtn.hidden).to.equal(false);
            expect(built.sendBtn.title).to.include('Queue');
        });

        it('remote, working with an empty draft: Stop is still offered', () => {
            const built = buildColumn(true, '');
            built.refresh();
            expect(built.sendBtn.classList.contains('theia-mod-stop')).to.equal(true);
        });
    });

    describe('send path', () => {
        let liveStatusModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-live-status');
        let snackbar: sinon.SinonStub;

        before(() => {
            const globals = globalThis as unknown as { DragEvent?: unknown };
            if (!globals.DragEvent) {
                globals.DragEvent = class DragEvent { };
            }
            liveStatusModule = require('./mobile-projects-transcript-sticky-composer-ui-live-status');
        });

        beforeEach(() => {
            snackbar = sinon.stub(MobileSnackbar, 'show');
        });

        /** A cloud side whose harness (`claude`) is not installed on the cloud, so a local send would stop at the install hint. */
        function sendContext(remote: boolean): {
            ctx: MobileProjectsTranscriptStickyComposerUiContext;
            sendRemoteMessage: sinon.SinonStub;
            signIn: sinon.SinonSpy;
            remount: sinon.SinonSpy;
            host: HTMLElement;
        } {
            const host = document.createElement('div');
            host.className = 'theia-mobile-projects-sticky-composer';
            host.innerHTML = '<textarea class="theia-mobile-projects-sticky-composer-input"></textarea>';
            document.body.append(host);
            const sendRemoteMessage = sinon.stub().resolves({ outcome: 'accepted' });
            const signIn = sinon.spy();
            const remount = sinon.spy();
            const cloudHandoff = {
                isCloudSide: () => true,
                isAvailable: () => false,
                remoteControlOf: () => remote ? REMOTE : undefined,
                areDevicesAvailable: () => true,
                listDevices: () => [],
                sendRemoteMessage,
                describeRemoteRefusal: () => 'REFUSED',
                describeRemoteFailure: () => 'FAILED',
            };
            const ctx = {
                host: {
                    cloudHandoff,
                    transcriptComposerHost: host,
                    transcriptComposerSendRefresh: () => undefined,
                    transcriptComposerDraft: '',
                    transcriptComposerContext: [],
                    transcriptComposerSummary: summary,
                    transcriptComposerBackendAgents: [
                        { id: 'claude', label: 'Claude', available: false },
                        { id: 'codex', label: 'Codex', available: true, connectionState: 'connected' },
                    ],
                    openAgentSignInTerminal: signIn,
                },
                remountTranscriptStickyComposer: remount,
            } as unknown as MobileProjectsTranscriptStickyComposerUiContext;
            return { ctx, sendRemoteMessage, signIn, remount, host };
        }

        function submit(ctx: MobileProjectsTranscriptStickyComposerUiContext, host: HTMLElement): Promise<void> {
            return liveStatusModule.submitTranscriptComposerDraftExtracted(ctx, 'Also add a test', project, summary, host, {
                resolvedPinnedId: 'claude',
                showApprovalPolicy: false,
                isLegacyTheiaChat: false,
            });
        }

        it('remote: a message goes to the computer although the cloud harness is not installed', async () => {
            const { ctx, sendRemoteMessage, signIn, remount, host } = sendContext(true);
            await submit(ctx, host);
            expect(sendRemoteMessage.calledOnce).to.equal(true);
            expect(sendRemoteMessage.firstCall.args[1]).to.equal('Also add a test');
            expect(signIn.called).to.equal(false);
            expect(remount.called).to.equal(false);
            expect(snackbar.called).to.equal(false);
        });

        it('local: the same message is held by the cloud harness install check and is not sent', async () => {
            const { ctx, sendRemoteMessage, signIn, remount, host } = sendContext(false);
            await submit(ctx, host);
            expect(sendRemoteMessage.called).to.equal(false);
            expect(signIn.calledWith('claude')).to.equal(true);
            expect(remount.called).to.equal(true);
        });
    });

    describe('handoff sync rebuilds the composer when the task moves to or from a computer', () => {
        let syncModule: typeof import('./mobile-projects-transcript-sticky-composer-ui-timeline');

        before(() => {
            const globals = globalThis as unknown as { DragEvent?: unknown };
            if (!globals.DragEvent) {
                globals.DragEvent = class DragEvent { };
            }
            syncModule = require('./mobile-projects-transcript-sticky-composer-ui-timeline');
        });

        /** A mounted task whose composer column was built with `builtRemote`; the lease now says `remote`. */
        function syncContext(builtRemote: boolean, remote: boolean): { ctx: MobileProjectsTranscriptStickyComposerUiContext; remount: sinon.SinonSpy } {
            const host = document.createElement('div');
            const column = document.createElement('div');
            column.className = 'theia-mobile-projects-sticky-composer-column';
            column.dataset.qaapRemoteControlled = builtRemote ? 'true' : 'false';
            column.innerHTML = '<textarea class="theia-mobile-projects-sticky-composer-input"></textarea>';
            host.append(column);
            document.body.append(host);
            const remount = sinon.spy();
            const handoff = remote
                ? { state: 'local', epoch: 1, movedToDevice: { deviceId: 'd1', deviceName: 'Studio Mac' } }
                : undefined;
            const ctx = {
                host: {
                    cloudHandoff: {
                        isCloudSide: () => true,
                        isAvailable: () => false,
                        remoteControlOf: () => remote ? REMOTE : undefined,
                        areDevicesAvailable: () => true,
                        listDevices: () => [],
                    },
                    transcriptComposerHost: host,
                    transcriptComposerSummary: { ...summary, handoff },
                    transcriptComposerDraft: '',
                },
                remountTranscriptStickyComposer: remount,
                refreshComposerActivityStack: () => undefined,
            } as unknown as MobileProjectsTranscriptStickyComposerUiContext;
            return { ctx, remount };
        }

        it('a task that moves to a computer rebuilds the composer', () => {
            const { ctx, remount } = syncContext(false, true);
            syncModule.syncTranscriptCloudHandoffExtracted(ctx);
            expect(remount.calledOnce).to.equal(true);
        });

        it('a task that moves back to the cloud rebuilds the composer, so the harness hint and badge return', () => {
            const { ctx, remount } = syncContext(true, false);
            syncModule.syncTranscriptCloudHandoffExtracted(ctx);
            expect(remount.calledOnce).to.equal(true);
        });

        it('no rebuild while the composer already matches the lease (remote)', () => {
            const { ctx, remount } = syncContext(true, true);
            syncModule.syncTranscriptCloudHandoffExtracted(ctx);
            expect(remount.called).to.equal(false);
        });

        it('no rebuild while the composer already matches the lease (local)', () => {
            const { ctx, remount } = syncContext(false, false);
            syncModule.syncTranscriptCloudHandoffExtracted(ctx);
            expect(remount.called).to.equal(false);
        });
    });
});
