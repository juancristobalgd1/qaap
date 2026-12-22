// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapCloudLinkStatus } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import type { QaapLocalHandoffPreview } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import {
    QaapCloudHandoffPushError,
    QaapCloudHandoffRequestError,
    QaapCloudHandoffService,
    type QaapCloudHandoffMoveRequest,
} from './qaap-cloud-handoff-service';
import type { QaapCloudHandoffMoveChoice } from './qaap-cloud-handoff-dialogs';
import {
    canOfferQaapBringBack,
    canOfferQaapMoveToCloud,
    describeQaapAutoHandoff,
    describeQaapCloudHandoffFailure,
    isQaapCloudHandoffComposerReadOnly,
    resolveQaapCloudHandoffUiState,
    resolveQaapCloudOpenUrl,
    resolveQaapCloudWebHandoffUiState,
    resolveQaapCloudHandoffFailureAction,
    describeQaapCloudHandoffPushFailure,
    buildQaapCloudHandoffRemoveLargeFilesPrompt,
    resolveQaapMoveToCloudChip,
    pickFreshestQaapHandoffLease,
    resolveQaapMoveToDevicePill,
} from '../common/qaap-cloud-handoff-ui-model';

disableImportJSDOM();

const PREVIEW: QaapLocalHandoffPreview = {
    ok: true, repoIdentity: 'github:octo/repo', branch: 'main', changedFiles: 3, unpushedCommits: 1, bytes: 2048, excluded: ['.env'], skipped: [],
};

interface PostCall {
    readonly path: string;
    readonly body: Record<string, unknown>;
    /** What the views show for conv-1 while the request runs. */
    readonly phaseDuring: string;
    readonly inFlightDuring: boolean;
    /** The chip showed "Preparing…" for conv-1 while the request ran. */
    readonly preparingDuring: boolean;
    readonly timeoutMs?: number;
}

/** The service with its seams (desktop check, HTTP, dialogs, notifications) replaced. */
class TestHandoffService extends QaapCloudHandoffService {
    desktop = true;
    posts: PostCall[] = [];
    replies: Array<(call: PostCall) => unknown> = [];
    moveChoice: QaapCloudHandoffMoveChoice | undefined = { remember: false };
    forceAnswer = false;
    linkPrompts = 0;
    confirms: QaapLocalHandoffPreview[] = [];
    forcePrompts = 0;
    successes: string[] = [];
    failures: unknown[] = [];
    retries: Array<(() => void) | undefined> = [];
    pushActions: Array<(() => void) | undefined> = [];
    pushFailures: Array<{ message: string; retry: (() => void) | undefined }> = [];
    pushes: string[] = [];
    pushReply: (cwd: string) => Promise<string | undefined> = async () => 'feature/login';
    largeFilesChoice: 'move-without' | 'ask-agent' | undefined = undefined;
    largeFilesAsked: Array<{ files: ReadonlyArray<{ path: string; bytes: number }>; limitBytes: number; canAskAgent: boolean }> = [];
    prefilled: Array<{ conversationId: string; text: string }> = [];
    notices: string[] = [];
    preparingAtConfirm: boolean[] = [];
    progress: string[] = [];
    stored = new Map<string, unknown>();
    statusError: Error | undefined;
    statusHangs = false;
    statusExtra: Partial<QaapCloudLinkStatus> = {};

    constructor(status: Partial<QaapCloudLinkStatus> | undefined) {
        super();
        const fields = this as unknown as Record<string, unknown>;
        fields.linkService = status === undefined ? undefined : {
            getStatus: async () => {
                if (this.statusError) {
                    throw this.statusError;
                }
                if (this.statusHangs) {
                    return new Promise(() => undefined);
                }
                return { enabled: true, storageAvailable: true, cloudUrl: 'https://qaaq.dev', ...status, ...this.statusExtra };
            },
        };
        fields.storage = {
            getData: async (key: string, fallback: unknown) => this.stored.get(key) ?? fallback,
            setData: async (key: string, value: unknown) => { this.stored.set(key, value); },
        };
    }

    protected override isDesktop(): boolean {
        return this.desktop;
    }

    protected override startDevicePolling(): void { }

    protected override async post<T>(path: string, body: object, timeoutMs?: number): Promise<T> {
        const state = this.stateOf({ id: 'conv-1' });
        const call: PostCall = {
            path, body: body as Record<string, unknown>, phaseDuring: state.phase, inFlightDuring: state.inFlight,
            preparingDuring: this.isPreparing('conv-1'), timeoutMs,
        };
        this.posts.push(call);
        const reply = this.replies.shift();
        return (reply ? reply(call) : { ok: true, state: 'cloud', epoch: 1 }) as T;
    }

    protected override async promptLink(): Promise<void> {
        this.linkPrompts++;
    }

    protected override async confirmMove(preview: QaapLocalHandoffPreview): Promise<QaapCloudHandoffMoveChoice | undefined> {
        this.confirms.push(preview);
        this.preparingAtConfirm.push(this.isPreparing('conv-1'));
        return this.moveChoice;
    }

    protected override async confirmForceBringBack(): Promise<boolean> {
        this.forcePrompts++;
        return this.forceAnswer;
    }

    protected override notifyProgress(message: string): void {
        this.progress.push(message);
    }

    protected override endProgress(): void {
        this.progress.push('<end>');
    }

    movedNotices: string[] = [];

    protected override notifyMoved(conversationId: string): void {
        this.movedNotices.push(conversationId);
        this.successes.push('Moved to Qaaq cloud');
    }

    protected override notifySuccess(message: string): void {
        this.successes.push(message);
    }

    /** The toast's single action, as the real notifyFailure picks it. */
    protected override notifyFailure(error: unknown, actions: { readonly retry?: () => void; readonly pushBranch?: () => void } = {}): void {
        this.failures.push(error);
        const code = error instanceof QaapCloudHandoffRequestError ? error.code : 'unexpected';
        const offered = resolveQaapCloudHandoffFailureAction(code);
        this.retries.push(offered === 'retry' ? actions.retry : undefined);
        this.pushActions.push(offered === 'push-branch' ? actions.pushBranch : undefined);
    }

    protected override async chooseLargeFilesAction(files: ReadonlyArray<{ path: string; bytes: number }>, limitBytes: number,
        canAskAgent: boolean): Promise<'move-without' | 'ask-agent' | undefined> {
        this.largeFilesAsked.push({ files, limitBytes, canAskAgent });
        return this.largeFilesChoice;
    }

    protected override notifyPushFailure(message: string, retry: (() => void) | undefined): void {
        this.pushFailures.push({ message, retry });
    }

    protected override async pushBranch(cwd: string): Promise<string | undefined> {
        this.pushes.push(cwd);
        return this.pushReply(cwd);
    }

    protected override notifyNotice(message: string): void {
        this.notices.push(message);
    }
}

/** The service with a short link-check timeout, to cover a hung Electron IPC call. */
class ShortTimeoutHandoffService extends TestHandoffService {
    protected override readonly statusCheckTimeoutMs = 20;
}

/** Keeps the real HTTP seam (`post`) so its timeout and transport errors are covered with a stubbed `fetch`. */
class RealPostHandoffService extends TestHandoffService {
    callPost<T>(path: string, timeoutMs?: number): Promise<T> {
        return QaapCloudHandoffService.prototype['post'].call(this, path, {}, timeoutMs) as Promise<T>;
    }
}

const MOVE: QaapCloudHandoffMoveRequest = { conversationId: 'conv-1', projectKey: '/Users/me/repo/' };

async function ready(service: TestHandoffService): Promise<TestHandoffService> {
    await service.refreshStatus();
    return service;
}

describe('QaapCloudHandoffService', () => {

    useSuiteJSDOM();

    describe('UI state', () => {
        it('follows the lease, and a transfer this window runs takes precedence', () => {
            expect(resolveQaapCloudHandoffUiState(undefined, undefined)).to.deep.equal({ phase: 'local', inFlight: false });
            expect(resolveQaapCloudHandoffUiState({ state: 'cloud' }, undefined)).to.deep.equal({ phase: 'cloud', inFlight: false });
            expect(resolveQaapCloudHandoffUiState({ state: 'cloud' }, 'returning')).to.deep.equal({ phase: 'returning', inFlight: true });
            expect(resolveQaapCloudHandoffUiState({ state: 'moving' }, undefined)).to.deep.equal({ phase: 'moving', inFlight: false });
        });

        it('offers Move only while local and idle, Bring back in the cloud or after an interrupted return; read-only unless local', () => {
            const local = resolveQaapCloudHandoffUiState(undefined, undefined);
            const cloud = resolveQaapCloudHandoffUiState({ state: 'cloud' }, undefined);
            const returningHere = resolveQaapCloudHandoffUiState(undefined, 'returning');
            const returningLeftover = resolveQaapCloudHandoffUiState({ state: 'returning' }, undefined);
            expect(canOfferQaapMoveToCloud(local, 'idle')).to.equal(true);
            expect(canOfferQaapMoveToCloud(local, 'streaming')).to.equal(false);
            expect(canOfferQaapMoveToCloud(cloud, 'idle')).to.equal(false);
            expect([cloud, returningHere, returningLeftover].map(canOfferQaapBringBack)).to.deep.equal([true, false, true]);
            expect([local, cloud, returningHere].map(isQaapCloudHandoffComposerReadOnly)).to.deep.equal([false, true, true]);
        });

        it('on the web side, only a lease the desktop took back locks the cloud copy', () => {
            expect(resolveQaapCloudWebHandoffUiState(undefined)).to.equal(undefined);
            expect(resolveQaapCloudWebHandoffUiState({ state: 'cloud' })).to.equal(undefined);
            expect(resolveQaapCloudWebHandoffUiState({ state: 'returning' })).to.equal(undefined);
            const returned = resolveQaapCloudWebHandoffUiState({ state: 'local' })!;
            expect(returned).to.deep.equal({ phase: 'local', inFlight: false, returnedToDesktop: true });
            expect(isQaapCloudHandoffComposerReadOnly(returned)).to.equal(true);
        });

        it('deep-links Open on qaaq.dev / Continue on phone to the conversation', () => {
            expect(resolveQaapCloudOpenUrl('https://qaaq.dev')).to.equal('https://qaaq.dev/');
            expect(resolveQaapCloudOpenUrl('https://qaaq.dev//', '  ')).to.equal('https://qaaq.dev/');
            expect(resolveQaapCloudOpenUrl('https://qaaq.dev/', 'conv 1/2')).to.equal('https://qaaq.dev/?qaap_conversation=conv%201%2F2');
        });

        it('maps error codes to friendly messages, listing the paths', () => {
            const secrets = describeQaapCloudHandoffFailure({ code: 'secrets_in_unpushed_commits', paths: ['.env', 'id_rsa'] });
            expect(secrets).to.contain('.env, id_rsa').and.to.contain('Remove them from those commits').and.to.contain('push');
            expect(describeQaapCloudHandoffFailure({ code: 'no_remote_base' })).to.contain('GitHub');
            expect(describeQaapCloudHandoffFailure({ code: 'cloud_sign_in_required' })).to.contain('Sign in to qaaq.dev');
            expect(describeQaapCloudHandoffFailure({ code: 'return_too_large', paths: ['big.bin'] })).to.contain('big.bin');
            expect(describeQaapCloudHandoffFailure({ code: 'transfer_interrupted' })).to.contain('Try again');
            expect(describeQaapCloudHandoffFailure({ code: 'weird', message: 'boom' })).to.contain('boom');
        });
    });

    it('is unavailable (renders nothing, does nothing) outside the desktop app or with the flag off', async () => {
        const browser = new TestHandoffService({});
        browser.desktop = false;
        await browser.refreshStatus();
        const flagOff = await ready(new TestHandoffService({ enabled: false, linked: { login: 'octo', deviceName: 'Mac' } }));
        const noBridge = await ready(new TestHandoffService(undefined));
        for (const service of [browser, flagOff, noBridge]) {
            expect(service.isAvailable()).to.equal(false);
            expect(await service.moveToCloud(MOVE)).to.equal('unavailable');
            expect(await service.bringBack('conv-1')).to.equal('unavailable');
            expect(service.newTaskTarget('p')).to.equal('local');
            expect(service.posts).to.deep.equal([]);
            // A click on a stale chip still says why nothing happens.
            expect(service.notices).to.have.length(1);
        }
    });

    it('asks to link first when the desktop is not linked, and sends nothing', async () => {
        const service = await ready(new TestHandoffService({}));
        expect(service.isAvailable()).to.equal(true);
        expect(await service.moveToCloud(MOVE)).to.equal('cancelled');
        expect(service.linkPrompts).to.equal(1);
        expect(service.posts).to.deep.equal([]);
    });

    it('moves local → moving → cloud: preview, confirmation, then the move (the spinner shows while it runs)', async () => {
        const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
        const changes: Array<string | undefined> = [];
        service.onDidChange(id => changes.push(id));
        service.replies.push(() => PREVIEW, () => ({ ok: true, state: 'cloud', epoch: 1 }));
        expect(await service.moveToCloud(MOVE)).to.equal('moved');
        expect(service.posts.map(call => call.path)).to.deep.equal([
            '/qaap/api/cloud-handoff/conversations/conv-1/preview',
            '/qaap/api/cloud-handoff/conversations/conv-1/move-to-cloud',
        ]);
        expect(service.confirms).to.deep.equal([PREVIEW]);
        expect(service.posts[0]).to.include({ phaseDuring: 'local', inFlightDuring: false });
        expect(service.posts[1]).to.include({ phaseDuring: 'moving', inFlightDuring: true });
        expect(service.stateOf({ id: 'conv-1', handoff: { state: 'cloud' } })).to.deep.equal({ phase: 'cloud', inFlight: false });
        // "Preparing…" on and off, then the transfer's spinner on and off.
        expect(changes).to.deep.equal(['conv-1', 'conv-1', 'conv-1', 'conv-1']);
        expect(service.successes).to.have.length(1);
    });

    it('cancelling the confirmation moves nothing; "Remember for this project" skips it next time', async () => {
        const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
        service.moveChoice = undefined;
        service.replies.push(() => PREVIEW);
        expect(await service.moveToCloud(MOVE)).to.equal('cancelled');
        expect(service.posts.map(call => call.path.split('/').pop())).to.deep.equal(['preview']);

        service.moveChoice = { remember: true };
        service.replies.push(() => PREVIEW);
        expect(await service.moveToCloud(MOVE)).to.equal('moved');
        expect(await service.isProjectRemembered('/Users/me/repo')).to.equal(true);
        expect(service.stored.get('qaap.cloudHandoff.confirmedProjects')).to.deep.equal(['/Users/me/repo']);

        service.posts = [];
        expect(await service.moveToCloud({ ...MOVE, start: '  Fix the login page  ' })).to.equal('moved');
        expect(service.posts.map(call => call.path.split('/').pop())).to.deep.equal(['move-to-cloud']);
        expect(service.posts[0].body).to.deep.equal({ start: { message: 'Fix the login page' } });
        expect(service.confirms).to.have.length(2);
    });

    it('shows a neutral "Moving to the cloud…" progress for a new task (no banner yet), ended on failure', async () => {
        const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
        service.replies.push(() => PREVIEW, () => ({ ok: true, state: 'cloud', epoch: 1 }));
        expect(await service.moveToCloud({ ...MOVE, start: 'hello' })).to.equal('moved');
        expect(service.progress).to.deep.equal(['Moving to the cloud…']);
        service.progress = [];
        service.replies.push(() => PREVIEW, () => { throw new QaapCloudHandoffRequestError('no_remote_base', undefined, 422); });
        expect(await service.moveToCloud({ ...MOVE, start: 'hello' })).to.equal('failed');
        expect(service.progress).to.deep.equal(['Moving to the cloud…', '<end>']);
        // An open conversation shows the banner instead.
        service.progress = [];
        service.replies.push(() => PREVIEW);
        await service.moveToCloud(MOVE);
        expect(service.progress).to.deep.equal([]);
    });

    it('reports a refused preview or move with its code and clears the in-flight state', async () => {
        const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
        service.replies.push(() => { throw new QaapCloudHandoffRequestError('secrets_in_unpushed_commits', 'secrets', 422, ['.env']); });
        expect(await service.moveToCloud(MOVE)).to.equal('failed');
        expect((service.failures[0] as QaapCloudHandoffRequestError).paths).to.deep.equal(['.env']);
        expect(service.confirms).to.deep.equal([]);

        service.replies.push(() => PREVIEW, () => { throw new QaapCloudHandoffRequestError('transfer_interrupted', undefined, 502); });
        expect(await service.moveToCloud(MOVE)).to.equal('failed');
        expect((service.failures[1] as QaapCloudHandoffRequestError).code).to.equal('transfer_interrupted');
        expect(service.stateOf({ id: 'conv-1', handoff: { state: 'moving' } })).to.deep.equal({ phase: 'moving', inFlight: false });
    });

    it('brings back cloud → returning → local, offering to stop a running cloud turn (busy → force)', async () => {
        const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
        service.replies.push(() => { throw new QaapCloudHandoffRequestError('busy', 'A turn is running', 409); });
        expect(await service.bringBack('conv-1')).to.equal('cancelled');
        expect(service.forcePrompts).to.equal(1);
        expect(service.posts.map(call => call.body)).to.deep.equal([{ force: false }]);

        service.posts = [];
        service.forceAnswer = true;
        service.replies.push(() => { throw new QaapCloudHandoffRequestError('busy', 'A turn is running', 409); },
            () => ({ ok: true, state: 'local', epoch: 2, applied: 'fast-forward' }));
        expect(await service.bringBack('conv-1')).to.equal('returned');
        expect(service.posts.map(call => [call.path.split('/').pop(), call.body.force, call.phaseDuring, call.inFlightDuring])).to.deep.equal([
            ['bring-back', false, 'returning', true],
            ['bring-back', true, 'returning', true],
        ]);
        expect(service.stateOf({ id: 'conv-1', handoff: { state: 'local' } })).to.deep.equal({ phase: 'local', inFlight: false });
        expect(service.successes).to.deep.equal(['Back on this computer']);
    });

    it('reports a conflict return and other bring-back failures', async () => {
        const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
        service.replies.push(() => ({ ok: true, state: 'local', epoch: 2, applied: 'conflict', worktreePath: '/wt' }));
        expect(await service.bringBack('conv-1')).to.equal('returned');
        expect(service.successes[0]).to.contain('separate worktree');
        service.replies.push(() => { throw new QaapCloudHandoffRequestError('return_too_large', undefined, 413, ['big.bin']); });
        expect(await service.bringBack('conv-1')).to.equal('failed');
        expect(service.forcePrompts).to.equal(0);
    });

    it('new task target: Cloud needs a linked account, otherwise it asks to link and stays on this computer', async () => {
        const unlinked = await ready(new TestHandoffService({}));
        expect(await unlinked.chooseNewTaskTarget('p1', 'cloud')).to.equal('local');
        expect(unlinked.linkPrompts).to.equal(1);
        expect(unlinked.newTaskTarget('p1')).to.equal('local');

        const linked = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
        expect(await linked.chooseNewTaskTarget('p1', 'cloud')).to.equal('cloud');
        expect(linked.newTaskTarget('p1')).to.equal('cloud');
        expect(linked.newTaskTarget('p2')).to.equal('local');
        expect(await linked.chooseNewTaskTarget('p1', 'local')).to.equal('local');
    });

    describe('Move to cloud: every click gives visible feedback', () => {
        const LINKED = { linked: { login: 'octo', deviceName: 'Mac' } };

        it('shows "Preparing…" while the dry run runs, and hands over to the confirmation', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            const changes: Array<string | undefined> = [];
            service.onDidChange(id => changes.push(id));
            service.moveChoice = undefined;
            service.replies.push(() => PREVIEW);
            const pending = service.moveToCloud(MOVE);
            expect(service.isPreparing('conv-1')).to.equal(true);
            expect(await pending).to.equal('cancelled');
            expect(service.posts[0]).to.include({ preparingDuring: true });
            expect(service.posts[0].timeoutMs).to.be.a('number');
            expect(service.preparingAtConfirm).to.deep.equal([false]);
            expect(service.isPreparing('conv-1')).to.equal(false);
            expect(changes).to.deep.equal(['conv-1', 'conv-1']);
        });

        it('a second click while preparing starts nothing new and says so', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.moveChoice = undefined;
            service.replies.push(() => PREVIEW);
            const first = service.moveToCloud(MOVE);
            expect(await service.moveToCloud(MOVE)).to.equal('cancelled');
            await first;
            expect(service.posts).to.have.length(1);
            expect(service.notices).to.have.length(1);
        });

        it('a dry run that fails transiently clears "Preparing…" and shows the reason with Try again', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.replies.push(() => { throw new QaapCloudHandoffRequestError('local_backend_unreachable', undefined, 0); });
            expect(await service.moveToCloud(MOVE)).to.equal('failed');
            expect(service.isPreparing('conv-1')).to.equal(false);
            expect((service.failures[0] as QaapCloudHandoffRequestError).code).to.equal('local_backend_unreachable');
            const retry = service.retries[0];
            expect(retry).to.be.a('function');
            service.moveChoice = undefined;
            service.replies.push(() => PREVIEW);
            retry!();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(service.posts).to.have.length(2);
        });

        it('an unexpected error while preparing is still reported, never swallowed', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.replies.push(() => { throw new TypeError('boom'); });
            expect(await service.moveToCloud(MOVE)).to.equal('failed');
            expect(service.failures[0]).to.be.instanceOf(TypeError);
            expect(describeQaapCloudHandoffFailure({ code: 'unexpected', message: 'boom' })).to.contain('boom');
        });

        it('a failing link check reports "could not check your link" with Try again, and sends nothing', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.statusError = new Error('IPC closed');
            expect(await service.moveToCloud(MOVE)).to.equal('unavailable');
            expect((service.failures[0] as QaapCloudHandoffRequestError).code).to.equal('status_unavailable');
            expect(service.retries[0]).to.be.a('function');
            expect(service.posts).to.deep.equal([]);
            expect(service.isPreparing('conv-1')).to.equal(false);
            expect(describeQaapCloudHandoffFailure({ code: 'status_unavailable' })).to.contain('Qaaq cloud link');
        });

        it('a hung link check times out instead of leaving the chip busy forever', async () => {
            const service = await ready(new ShortTimeoutHandoffService(LINKED));
            service.statusHangs = true;
            expect(await service.moveToCloud(MOVE)).to.equal('failed');
            expect((service.failures[0] as QaapCloudHandoffRequestError).code).to.equal('status_unavailable');
            expect(service.isPreparing('conv-1')).to.equal(false);
        });

        it('not linked: clears "Preparing…" before the link prompt opens', async () => {
            const service = await ready(new TestHandoffService({}));
            expect(await service.moveToCloud(MOVE)).to.equal('cancelled');
            expect(service.linkPrompts).to.equal(1);
            expect(service.isPreparing('conv-1')).to.equal(false);
        });

        it('maps a dry-run timeout and an unreachable desktop backend to their own messages', async () => {
            const service = new RealPostHandoffService(LINKED);
            const originalFetch = globalThis.fetch;
            try {
                globalThis.fetch = ((_input: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
                })) as typeof fetch;
                const timedOut = await service.callPost('/x', 10).catch((error: unknown) => error);
                expect((timedOut as QaapCloudHandoffRequestError).code).to.equal('preview_timeout');

                globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
                const unreachable = await service.callPost('/x').catch((error: unknown) => error);
                expect((unreachable as QaapCloudHandoffRequestError).code).to.equal('local_backend_unreachable');
            } finally {
                globalThis.fetch = originalFetch;
            }
            expect(describeQaapCloudHandoffFailure({ code: 'preview_timeout' })).to.contain('took too long');
            expect(describeQaapCloudHandoffFailure({ code: 'local_backend_unreachable' })).to.contain('desktop app');
        });
    });

    describe('Move to cloud chip decision', () => {
        const local = resolveQaapCloudHandoffUiState(undefined, undefined);

        it('is ready while local and idle, busy while preparing, disabled with a reason during a turn', () => {
            expect(resolveQaapMoveToCloudChip(local, { agentWorking: false, preparing: false }))
                .to.deep.equal({ disabled: false, busy: false, reason: 'ready' });
            expect(resolveQaapMoveToCloudChip(local, { agentWorking: false, preparing: true }))
                .to.deep.equal({ disabled: true, busy: true, reason: 'preparing' });
            expect(resolveQaapMoveToCloudChip(local, { agentWorking: true, preparing: false }))
                .to.deep.equal({ disabled: true, busy: false, reason: 'turn-running' });
        });

        it('hides when the conversation is not here or a transfer owns the banner', () => {
            const options = { agentWorking: false, preparing: false };
            expect(resolveQaapMoveToCloudChip(undefined, options)).to.equal(undefined);
            expect(resolveQaapMoveToCloudChip(resolveQaapCloudHandoffUiState({ state: 'cloud' }, undefined), options)).to.equal(undefined);
            expect(resolveQaapMoveToCloudChip(resolveQaapCloudHandoffUiState(undefined, 'moving'), options)).to.equal(undefined);
            expect(resolveQaapMoveToCloudChip({ phase: 'local', inFlight: false, returnedToDesktop: true }, options)).to.equal(undefined);
        });
    });

    describe('Move to cloud: "Push branch" for a branch GitHub does not have yet', () => {
        const LINKED = { linked: { login: 'octo', deviceName: 'Mac' } };
        const WITH_CWD: QaapCloudHandoffMoveRequest = { ...MOVE, cwd: '/Users/me/.qaap/worktrees/conv-1' };
        const noRemoteBase = (): never => { throw new QaapCloudHandoffRequestError('no_remote_base', 'no commit in common', 422); };
        const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

        it('offers Push branch for no_remote_base, a message only when a GitHub remote is missing, Try again when transient', () => {
            expect(resolveQaapCloudHandoffFailureAction('no_remote_base')).to.equal('push-branch');
            for (const code of ['not_github_remote', 'no_remote', 'secrets_in_unpushed_commits', 'bundle_too_large', 'not_found']) {
                expect(resolveQaapCloudHandoffFailureAction(code), code).to.equal('none');
            }
            for (const code of ['cloud_unreachable', 'preview_timeout', 'status_unavailable', 'transfer_interrupted', 'unexpected']) {
                expect(resolveQaapCloudHandoffFailureAction(code), code).to.equal('retry');
            }
            expect(describeQaapCloudHandoffFailure({ code: 'not_github_remote' })).to.contain('Connect this project to a GitHub repository');
            expect(describeQaapCloudHandoffFailure({ code: 'no_remote' })).to.contain('not connected to GitHub');
        });

        it('a refused dry run for no_remote_base offers Push branch (not Try again); without a cwd, only the message', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.replies.push(noRemoteBase);
            expect(await service.moveToCloud(WITH_CWD)).to.equal('failed');
            expect(service.pushActions[0]).to.be.a('function');
            expect(service.retries[0]).to.equal(undefined);

            service.replies.push(noRemoteBase);
            expect(await service.moveToCloud(MOVE)).to.equal('failed');
            expect(service.pushActions[1]).to.equal(undefined);
            expect(service.retries[1]).to.equal(undefined);

            service.replies.push(() => { throw new QaapCloudHandoffRequestError('not_github_remote', undefined, 422); });
            expect(await service.moveToCloud(WITH_CWD)).to.equal('failed');
            expect(service.pushActions[2]).to.equal(undefined);
            expect(service.retries[2]).to.equal(undefined);
        });

        it('Push branch pushes the conversation\'s checkout, shows progress, then resumes the move up to the confirmation', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.replies.push(noRemoteBase);
            await service.moveToCloud(WITH_CWD);
            service.moveChoice = undefined;
            service.replies.push(() => PREVIEW);
            const pushing = service.pushBranchThenMove(WITH_CWD);
            expect(service.isPreparing('conv-1'), 'busy chip while pushing').to.equal(true);
            expect(await pushing).to.equal('cancelled');
            expect(service.pushes).to.deep.equal(['/Users/me/.qaap/worktrees/conv-1']);
            expect(service.progress).to.deep.equal(['Pushing branch…', 'Pushed feature/login. Preparing the move…']);
            expect(service.posts.map(call => call.path.split('/').pop())).to.deep.equal(['preview', 'preview']);
            expect(service.confirms).to.deep.equal([PREVIEW]);
            expect(service.isPreparing('conv-1')).to.equal(false);
        });

        it('the toast action itself runs the push and the resumed move', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.replies.push(noRemoteBase);
            await service.moveToCloud(WITH_CWD);
            service.replies.push(() => PREVIEW, () => ({ ok: true, state: 'cloud', epoch: 1 }));
            service.pushActions[0]!();
            for (let i = 0; i < 5; i++) {
                await settle();
            }
            expect(service.pushes).to.have.length(1);
            expect(service.successes).to.deep.equal(['Moved to Qaaq cloud']);
        });

        it('a failed push says why, offers Try again only when it can help, and never resumes the move', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.pushReply = async () => { throw new QaapCloudHandoffPushError('non-fast-forward', 'rejected'); };
            expect(await service.pushBranchThenMove(WITH_CWD)).to.equal('failed');
            expect(service.pushFailures[0].message).to.contain('newer commits');
            expect(service.pushFailures[0].retry).to.equal(undefined);
            expect(service.posts).to.deep.equal([]);
            expect(service.isPreparing('conv-1')).to.equal(false);

            service.pushReply = async () => { throw new QaapCloudHandoffPushError('auth', 'Authentication failed'); };
            expect(await service.pushBranchThenMove(WITH_CWD)).to.equal('failed');
            expect(service.pushFailures[1].message).to.contain('credentials');
            expect(service.pushFailures[1].retry).to.be.a('function');

            service.pushReply = async () => { throw new TypeError('Failed to fetch'); };
            expect(await service.pushBranchThenMove(WITH_CWD)).to.equal('failed');
            expect(service.pushFailures[2].message).to.contain('Failed to fetch');
            expect(service.pushFailures[2].retry).to.be.a('function');
        });

        it('a second Push branch (or Move) while pushing starts nothing and says so', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            let release: (branch: string) => void = () => undefined;
            service.pushReply = () => new Promise(resolve => { release = resolve; });
            service.moveChoice = undefined;
            service.replies.push(() => PREVIEW);
            const first = service.pushBranchThenMove(WITH_CWD);
            expect(await service.pushBranchThenMove(WITH_CWD)).to.equal('cancelled');
            expect(await service.moveToCloud(WITH_CWD)).to.equal('cancelled');
            expect(service.pushes).to.have.length(1);
            expect(service.notices).to.have.length(2);
            release('main');
            await first;
            expect(service.confirms).to.have.length(1);
        });

        it('maps push failure codes to next steps', () => {
            expect(describeQaapCloudHandoffPushFailure('rejected', 'protected branch hook declined')).to.contain('protected branch hook declined');
            expect(describeQaapCloudHandoffPushFailure('detached', undefined)).to.contain('detached HEAD');
            expect(describeQaapCloudHandoffPushFailure('no-remote', 'Add an "origin" remote before pushing.')).to.contain('origin');
            expect(describeQaapCloudHandoffPushFailure('failed', undefined)).to.contain('Try again');
        });
    });

    describe('Move to cloud: files too large to move', () => {
        const LINKED = { linked: { login: 'octo', deviceName: 'Mac' } };
        const MB = 1024 * 1024;
        const FILES = [{ path: 'Downloads/Superconductor-nightly-arm64.dmg', bytes: 180 * MB }, { path: 'ascii-magic-2.gif', bytes: 7.5 * MB }];
        const tooLarge = (): never => {
            throw new QaapCloudHandoffRequestError('bundle_too_large', 'too large', 413, FILES.map(file => file.path), FILES, 5 * MB);
        };
        const settle = async (): Promise<void> => {
            for (let i = 0; i < 6; i++) {
                await new Promise(resolve => setTimeout(resolve, 0));
            }
        };

        it('names each file with its size and the per-file limit, and never offers Try again', () => {
            const text = describeQaapCloudHandoffFailure({ code: 'bundle_too_large', files: FILES, limitBytes: 5 * MB });
            expect(text).to.contain('Downloads/Superconductor-nightly-arm64.dmg (180 MB)')
                .and.to.contain('ascii-magic-2.gif (7.5 MB)').and.to.contain('5 MB per-file limit');
            expect(describeQaapCloudHandoffFailure({ code: 'bundle_too_large', files: [FILES[0]], limitBytes: 5 * MB }))
                .to.equal('Downloads/Superconductor-nightly-arm64.dmg (180 MB) exceeds the 5 MB per-file limit for moving to Qaaq cloud.');
            expect(resolveQaapCloudHandoffFailureAction('bundle_too_large')).to.equal('none');
        });

        it('offers "Move without these files" / "Ask the agent" instead of a toast', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.setComposerPrefiller(() => true);
            service.replies.push(tooLarge);
            expect(await service.moveToCloud(MOVE)).to.equal('failed');
            await settle();
            expect(service.largeFilesAsked).to.deep.equal([{ files: FILES, limitBytes: 5 * MB, canAskAgent: true }]);
            expect(service.failures, 'no toast for this failure').to.deep.equal([]);
        });

        it('"Move without these files" resumes the move leaving exactly those paths out, confirmed even for a remembered project', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            await service['rememberProject'](MOVE.projectKey);
            service.largeFilesChoice = 'move-without';
            // Remembered project: the failure comes from the move itself.
            service.replies.push(tooLarge, () => ({ ...PREVIEW, omitted: FILES.map(file => file.path), commitsAsChanges: true }),
                () => ({ ok: true, state: 'cloud', epoch: 1 }));
            expect(await service.moveToCloud(MOVE)).to.equal('failed');
            await settle();
            const paths = service.posts.map(call => call.path.split('/').pop());
            expect(paths).to.deep.equal(['move-to-cloud', 'preview', 'move-to-cloud']);
            expect(service.posts[1].body).to.deep.equal({ omitPaths: FILES.map(file => file.path) });
            expect(service.posts[2].body).to.deep.equal({ omitPaths: FILES.map(file => file.path) });
            expect(service.confirms[0].omitted).to.deep.equal(FILES.map(file => file.path));
            expect(service.successes).to.deep.equal(['Moved to Qaaq cloud']);
        });

        it('"Ask the agent to remove them" prefills the composer with the prompt (not sent); without a composer it says so', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.setComposerPrefiller((conversationId, text) => {
                service.prefilled.push({ conversationId, text });
                return true;
            });
            service.largeFilesChoice = 'ask-agent';
            service.replies.push(tooLarge);
            await service.moveToCloud(MOVE);
            await settle();
            expect(service.prefilled).to.deep.equal([{ conversationId: 'conv-1', text: buildQaapCloudHandoffRemoveLargeFilesPrompt(FILES, 5 * MB) }]);
            expect(service.posts).to.have.length(1);

            service.setComposerPrefiller(() => false);
            service.replies.push(tooLarge);
            await service.moveToCloud(MOVE);
            await settle();
            expect(service.notices[service.notices.length - 1]).to.contain('Open the conversation');
        });

        it('the agent prompt asks to clean only the unpushed commits, without force-pushing or deleting the user\'s copies', () => {
            const prompt = buildQaapCloudHandoffRemoveLargeFilesPrompt(FILES, 5 * MB);
            expect(prompt).to.contain('Downloads/Superconductor-nightly-arm64.dmg, ascii-magic-2.gif');
            expect(prompt).to.contain('limit 5 MB per file');
            expect(prompt).to.contain('not pushed to the remote yet');
            expect(prompt).to.contain('never force-push history that is already pushed');
            expect(prompt).to.contain('do not delete my copies');
        });

        it('a new task created for the cloud only gets the message (its conversation is removed again)', async () => {
            const service = await ready(new TestHandoffService(LINKED));
            service.setComposerPrefiller(() => true);
            service.replies.push(() => PREVIEW, tooLarge);
            expect(await service.moveToCloud({ ...MOVE, start: 'build it' })).to.equal('failed');
            await settle();
            expect(service.largeFilesAsked).to.deep.equal([]);
            expect((service.failures[0] as QaapCloudHandoffRequestError).files).to.deep.equal(FILES);
        });

        it('reads the file sizes and the limit from the desktop backend\'s refusal', async () => {
            const service = new RealPostHandoffService(LINKED);
            const originalFetch = globalThis.fetch;
            try {
                globalThis.fetch = (async () => new Response(JSON.stringify({
                    ok: false, error: 'bundle_too_large', message: 'm', paths: ['a.dmg'], files: [{ path: 'a.dmg', bytes: 9 }, { path: 3 }], limitBytes: 5,
                }), { status: 413, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
                const refusal = await service.callPost('/x').catch((error: unknown) => error) as QaapCloudHandoffRequestError;
                expect(refusal.files).to.deep.equal([{ path: 'a.dmg', bytes: 9 }]);
                expect(refusal.limitBytes).to.equal(5);
            } finally {
                globalThis.fetch = originalFetch;
            }
        });
    });

    describe('after a move', () => {
        it('"Moved to Qaaq cloud" offers "Open in cloud" with this conversation\'s cloud URL', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            const opened: Array<{ url: string; external?: boolean }> = [];
            (service as unknown as { windowService: unknown }).windowService = {
                openNewWindow: (url: string, options?: { external?: boolean }) => { opened.push({ url, external: options?.external }); },
            };
            QaapCloudHandoffService.prototype['notifyMoved'].call(service, 'conv 1');
            const action = document.querySelector<HTMLButtonElement>('.theia-mobile-snackbar-action');
            expect(document.querySelector('.theia-mobile-snackbar')?.textContent).to.contain('Moved to Qaaq cloud');
            expect(action?.textContent).to.equal('Open in cloud');
            action!.click();
            expect(opened).to.deep.equal([{ url: 'https://qaaq.dev/?qaap_conversation=conv%201', external: true }]);
        });

        it('the move reports success through it for the moved conversation', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            service.replies.push(() => PREVIEW, () => ({ ok: true, state: 'cloud', epoch: 1 }));
            expect(await service.moveToCloud(MOVE)).to.equal('moved');
            expect(service.movedNotices).to.deep.equal(['conv-1']);
        });
    });

    describe('automatic handoff', () => {
        const withFetch = async (reply: (url: string, init?: RequestInit) => Response, run: (calls: Array<{ url: string; init?: RequestInit }>) => Promise<void>): Promise<void> => {
            const original = globalThis.fetch;
            const calls: Array<{ url: string; init?: RequestInit }> = [];
            globalThis.fetch = (async (url: string, init?: RequestInit) => { calls.push({ url, init }); return reply(url, init); }) as typeof fetch;
            try {
                await run(calls);
            } finally {
                globalThis.fetch = original;
            }
        };

        it('reads and writes the opt-in on the desktop backend', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            await withFetch((_url, init) => new Response(JSON.stringify({ enabled: init?.method === 'PUT' }), { status: 200 }), async calls => {
                expect(await service.getAutoSettings()).to.deep.equal({ enabled: false });
                expect(await service.setAutoSettings(true)).to.deep.equal({ enabled: true });
                expect(calls.map(call => `${call.init?.method} ${call.url}`)).to.deep.equal([
                    'GET /qaap/api/cloud-handoff/auto-settings', 'PUT /qaap/api/cloud-handoff/auto-settings']);
                expect(calls[1].init?.body).to.equal('{"enabled":true}');
                expect(calls[1].init?.credentials).to.equal('include');
            });
        });

        it('keeps "Accept tasks from my other devices" when reading and writing it, so a switched-off value stays off', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            await withFetch(() => new Response(JSON.stringify({ enabled: true, acceptRemoteTasks: false }), { status: 200 }), async calls => {
                expect(await service.getAutoSettings()).to.deep.equal({ enabled: true, acceptRemoteTasks: false });
                expect(await service.setAcceptRemoteTasks(false)).to.deep.equal({ enabled: true, acceptRemoteTasks: false });
                expect(calls[1].init?.method).to.equal('PUT');
                expect(calls[1].init?.body).to.equal('{"acceptRemoteTasks":false}');
            });
            await withFetch(() => new Response(JSON.stringify({ enabled: false }), { status: 200 }), async () => {
                expect(await service.getAutoSettings()).to.deep.equal({ enabled: false });
            });
        });

        it('raises a request error when the backend refuses or is unreachable', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            await withFetch(() => new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }), async () => {
                try {
                    await service.setAutoSettings(true);
                    expect.fail('expected a refusal');
                } catch (error) {
                    expect(error).to.be.instanceOf(QaapCloudHandoffRequestError);
                    expect((error as QaapCloudHandoffRequestError).code).to.equal('Forbidden');
                }
            });
            await withFetch(() => { throw new Error('offline'); }, async () => {
                try {
                    await service.getAutoSettings();
                    expect.fail('expected an error');
                } catch (error) {
                    expect((error as QaapCloudHandoffRequestError).code).to.equal('local_backend_unreachable');
                }
            });
        });

        it('shows a discreet "Updated from Qaaq cloud" toast when a conversation comes back from an automatic handoff, and not for a manual one', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            const toasts = (): string => document.querySelector('.theia-mobile-snackbar')?.textContent ?? '';
            service.stateOf({ id: 'c1', handoff: { state: 'moving', auto: { reason: 'suspend', at: 1 } } });
            service.stateOf({ id: 'c1', handoff: { state: 'cloud', auto: { reason: 'suspend', at: 1 } } });
            expect(toasts()).to.not.contain('Updated from Qaaq cloud');
            service.stateOf({ id: 'c1', handoff: { state: 'local' } });
            expect(toasts()).to.contain('Updated from Qaaq cloud');
            document.querySelector('.theia-mobile-snackbar')?.remove();
            // Seen again as local: no second toast. A manual round trip never toasts.
            service.stateOf({ id: 'c1', handoff: { state: 'local' } });
            service.stateOf({ id: 'c2', handoff: { state: 'cloud' } });
            service.stateOf({ id: 'c2', handoff: { state: 'local' } });
            expect(document.querySelector('.theia-mobile-snackbar')).to.equal(null);
        });

        it('describes the automatic handoff lines from the lease', () => {
            expect(describeQaapAutoHandoff(resolveQaapCloudHandoffUiState({ state: 'moving', auto: { reason: 'suspend', at: 1 } }, undefined)))
                .to.equal('Moved to the cloud when this computer slept');
            expect(describeQaapAutoHandoff(resolveQaapCloudHandoffUiState({ state: 'cloud', auto: { reason: 'heartbeat_lost', at: 1 } }, undefined)))
                .to.equal('Finishing in the cloud — comes back automatically');
            expect(describeQaapAutoHandoff(resolveQaapCloudHandoffUiState({ state: 'cloud' }, undefined))).to.equal(undefined);
            expect(describeQaapAutoHandoff(resolveQaapCloudHandoffUiState({ state: 'moving', auto: { reason: 'suspend', at: 1 } }, 'moving'))).to.equal(undefined);
            expect(describeQaapAutoHandoff(undefined)).to.equal(undefined);
        });
    });

    describe('move to a device (the phone)', () => {
        const mac = { id: 'device-aaaa-1111', deviceName: 'MacBook', createdAt: 1, scope: 'handoff' as const, online: true, lastSeenAt: 2_000 };
        const desk = { id: 'device-bbbb-2222', deviceName: 'Desk', createdAt: 1, scope: 'handoff' as const, online: true, lastSeenAt: 1_000 };
        const old = { id: 'device-cccc-3333', deviceName: 'Old laptop', createdAt: 1, scope: 'handoff' as const, online: false, lastSeenAt: 3 };
        const withFetch = async (reply: (url: string, init?: RequestInit) => Response, run: (calls: Array<{ url: string; init?: RequestInit }>) => Promise<void>): Promise<void> => {
            const original = globalThis.fetch;
            const calls: Array<{ url: string; init?: RequestInit }> = [];
            globalThis.fetch = (async (url: string, init?: RequestInit) => { calls.push({ url, init }); return reply(url, init); }) as typeof fetch;
            try {
                await run(calls);
            } finally {
                globalThis.fetch = original;
            }
        };
        const toast = (): string => document.querySelector('.theia-mobile-snackbar')?.textContent ?? '';

        it('lists the linked computers with their online state, most recently seen online one first, and tells when the cloud has none', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            await withFetch(() => new Response(JSON.stringify({ devices: [desk, old, mac], max: 5 }), { status: 200 }), async calls => {
                await service.refreshDevices();
                expect(calls[0].url).to.equal('/qaap/api/handoff/devices');
                expect(calls[0].init?.credentials).to.equal('include');
                expect(service.areDevicesAvailable()).to.equal(true);
                expect(service.listDevices()).to.have.length(3);
                expect(service.onlineDevices().map(device => device.deviceName)).to.deep.equal(['MacBook', 'Desk']);
            });
            await withFetch(() => new Response('{}', { status: 404 }), async () => {
                await service.refreshDevices();
                expect(service.areDevicesAvailable()).to.equal(false);
                expect(service.listDevices()).to.deep.equal([]);
            });
        });

        it('keeps polling after a transient failure: a 5xx, a network error or a bad answer keep the last list, only 404 and 501 stop it', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            // Never answered, then a 500: not available yet, but not refused either, so the poll asks again.
            await withFetch(() => new Response('{}', { status: 500 }), () => service.refreshDevices().then(() => undefined));
            expect(service.areDevicesAvailable()).to.equal(false);
            await withFetch(() => new Response(JSON.stringify({ devices: [mac], max: 5 }), { status: 200 }), () => service.refreshDevices().then(() => undefined));
            expect(service.areDevicesAvailable()).to.equal(true);
            expect(service.listDevices().map(device => device.id)).to.deep.equal([mac.id]);
            // A 500, a network error and a 200 without a list keep what was there.
            await withFetch(() => new Response('{}', { status: 500 }), () => service.refreshDevices().then(() => undefined));
            await withFetch(() => { throw new TypeError('Failed to fetch'); }, () => service.refreshDevices().then(() => undefined));
            await withFetch(() => new Response('{"unexpected":true}', { status: 200 }), () => service.refreshDevices().then(() => undefined));
            expect(service.areDevicesAvailable()).to.equal(true);
            expect(service.listDevices().map(device => device.id)).to.deep.equal([mac.id]);
            // 501 is a definitive "not available here".
            await withFetch(() => new Response('{}', { status: 501 }), () => service.refreshDevices().then(() => undefined));
            expect(service.areDevicesAvailable()).to.equal(false);
            expect(service.listDevices()).to.deep.equal([]);
        });

        it('starts a new task on a computer: posts its first message with the device, and a refusal throws the cloud reason', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            service.desktop = false;
            service.replies.push(() => ({ ok: true, deviceName: 'MacBook', conversationIds: ['conv-1'] }));
            await withFetch(() => new Response('{}', { status: 404 }), async () => {
                await service.startOnDevice('conv-1', 'device-aaaa-1111', 'Build the login page');
                expect(service.posts[service.posts.length - 1].path).to.equal('/qaap/api/handoff/conversations/conv-1/send-to-device');
                expect(service.posts[service.posts.length - 1].body).to.deep.equal({ deviceId: 'device-aaaa-1111', start: { message: 'Build the login page' } });
            });
            service.replies.push(() => { throw new QaapCloudHandoffRequestError('bad_request', 'Only a new task that has no messages yet can start on your computer.', 400); });
            let thrown: Error | undefined;
            try {
                await service.startOnDevice('conv-1', 'device-aaaa-1111', 'hello');
            } catch (error) {
                thrown = error as Error;
            }
            expect(thrown?.message).to.contain('Only a new task that has no messages yet');
        });

        it('says "<computer> does not accept remote tasks" when the computer declined', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            service.desktop = false;
            (service as unknown as { devices: unknown[] }).devices = [mac];
            service.stateOf({ id: 'c5', handoff: { state: 'cloud', deviceFailure: { at: Date.now(), deviceId: mac.id, reason: 'declined' } } });
            expect(toast()).to.contain('MacBook does not accept remote tasks');
        });

        it('unlinks a computer from the web and refreshes the list', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            await withFetch((_url, init) => init?.method === 'DELETE' ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ devices: [], max: 5 }), { status: 200 }), async calls => {
                expect(await service.unlinkDevice('device-aaaa-1111')).to.equal(true);
                expect(calls.map(call => `${call.init?.method ?? 'GET'} ${call.url}`)).to.deep.equal([
                    'DELETE /qaap/api/handoff/devices/device-aaaa-1111', 'GET /qaap/api/handoff/devices']);
            });
        });

        it('asks the cloud to move the task to the chosen computer and says so; a refusal is shown, not swallowed', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            service.desktop = false;
            await withFetch(() => new Response(JSON.stringify({ devices: [mac], max: 5 }), { status: 200 }), () => service.refreshDevices().then(() => undefined));
            service.replies.push(() => ({ ok: true, deviceName: 'MacBook', conversationIds: ['conv-1'] }));
            expect(await service.moveToDevice('conv-1', 'device-aaaa-1111')).to.equal('requested');
            expect(service.posts[0].path).to.equal('/qaap/api/handoff/conversations/conv-1/send-to-device');
            expect(service.posts[0].body).to.deep.equal({ deviceId: 'device-aaaa-1111' });
            expect(toast()).to.contain('Moving to MacBook…');
            service.replies.push(() => { throw new QaapCloudHandoffRequestError('device_offline', 'MacBook is not online right now.', 409); });
            await withFetch(() => new Response('{}', { status: 404 }), async () => {
                expect(await service.moveToDevice('conv-1', 'device-aaaa-1111')).to.equal('failed');
            });
            expect(toast()).to.contain('MacBook is not online right now.');
        });

        it('shows the outcome once: "Moved to <device>", the desktop not taking it, and on the desktop "Moved here from the cloud"', async () => {
            const service = await ready(new TestHandoffService({ linked: { login: 'octo', deviceName: 'Mac' } }));
            service.desktop = false;
            await withFetch(() => new Response(JSON.stringify({ devices: [mac], max: 5 }), { status: 200 }), () => service.refreshDevices().then(() => undefined));
            const clear = (): void => { document.querySelector('.theia-mobile-snackbar')?.remove(); };
            service.stateOf({ id: 'c1', handoff: { state: 'local', movedToDevice: { deviceId: mac.id, at: Date.now() } } });
            expect(toast()).to.contain('Moved to MacBook');
            clear();
            service.stateOf({ id: 'c1', handoff: { state: 'local', movedToDevice: { deviceId: mac.id, at: Date.now() - 1 } } });
            service.stateOf({ id: 'c1', handoff: { state: 'local', movedToDevice: { deviceId: mac.id, at: Number.MAX_SAFE_INTEGER } } });
            clear();
            service.stateOf({ id: 'c2', handoff: { state: 'cloud', deviceFailure: { at: Date.now(), deviceId: mac.id, reason: 'timeout' } } });
            expect(toast()).to.contain('did not take this task');
            clear();
            service.stateOf({ id: 'c2', handoff: { state: 'cloud', deviceFailure: { at: Date.now() - 5, deviceId: mac.id, reason: 'timeout' } } });
            service.stateOf({ id: 'c2', handoff: { state: 'cloud', deviceFailure: { at: Date.now(), deviceId: mac.id, reason: 'timeout' } } });
            // Old outcomes (an earlier session) are not toasted.
            clear();
            service.stateOf({ id: 'c3', handoff: { state: 'local', movedToDevice: { deviceId: mac.id, at: Date.now() - 60 * 60_000 } } });
            expect(document.querySelector('.theia-mobile-snackbar')).to.equal(null);
            service.desktop = true;
            service.stateOf({ id: 'c4', handoff: { state: 'local', movedHereAt: Date.now() } });
            expect(toast()).to.contain('Moved here from the cloud');
            clear();
            service.stateOf({ id: 'c4', handoff: { state: 'local', movedHereAt: Date.now() - 100_000 } });
        });

        it('offers the pill only for a conversation in the cloud with a computer online, most recently seen first', () => {
            const pill = (handoff: Parameters<typeof resolveQaapMoveToDevicePill>[0], devices = [desk, mac, old]): ReturnType<typeof resolveQaapMoveToDevicePill> =>
                resolveQaapMoveToDevicePill(handoff, devices);
            expect(pill(undefined)!.primary.deviceName).to.equal('MacBook');
            expect(pill(undefined)!.others.map(device => device.deviceName)).to.deep.equal(['Desk']);
            expect(pill({ state: 'cloud' })!.busy).to.equal(false);
            expect(pill(undefined, [old])).to.equal(undefined);
            expect(pill(undefined, [])).to.equal(undefined);
            // The finished move (epoch + 1, no pendingDevice) wins over a stale copy that still waits for the desktop.
            const stale = { state: 'cloud' as const, epoch: 1, pendingDevice: { deviceId: mac.id, requestedAt: 1 } };
            const done = { state: 'local' as const, epoch: 2, movedToDevice: { deviceId: mac.id, at: 2 } };
            expect(pickFreshestQaapHandoffLease([stale, done])).to.equal(done);
            expect(pickFreshestQaapHandoffLease([done, stale])).to.equal(done);
            expect(pickFreshestQaapHandoffLease([undefined, stale])).to.equal(stale);
            expect(pickFreshestQaapHandoffLease([undefined])).to.equal(undefined);
            expect(resolveQaapMoveToDevicePill(pickFreshestQaapHandoffLease([stale, done]), [desk, mac, old])).to.equal(undefined);
            expect(resolveQaapMoveToDevicePill(undefined, undefined)).to.equal(undefined);
            // Not in the cloud: back on a desktop, in transit.
            for (const state of ['local', 'moving', 'returning'] as const) {
                expect(pill({ state }), state).to.equal(undefined);
            }
            const waiting = pill({ state: 'cloud', pendingDevice: { deviceId: desk.id, requestedAt: 1 } })!;
            expect(waiting).to.include({ busy: true });
            expect(waiting.primary.deviceName).to.equal('Desk');
            expect(waiting.others).to.deep.equal([]);
        });

        it('shows a pulled copy that the cloud has not confirmed as read-only in transit on the desktop', () => {
            expect(resolveQaapCloudHandoffUiState({ state: 'local', arriving: { requestId: 'r1', since: 1 } }, undefined)).to.deep.equal({ phase: 'returning', inFlight: true });
            expect(resolveQaapCloudHandoffUiState({ state: 'local' }, undefined)).to.deep.equal({ phase: 'local', inFlight: false });
        });

        it('shows a conversation waiting for its computer as read-only in transit on the web', () => {
            expect(resolveQaapCloudWebHandoffUiState({ state: 'cloud', pendingDevice: { deviceId: mac.id, requestedAt: 1 } }))
                .to.deep.equal({ phase: 'returning', inFlight: true, movingToDevice: { deviceId: mac.id } });
            expect(resolveQaapCloudWebHandoffUiState({ state: 'cloud', pendingDevice: { deviceId: mac.id, requestedAt: 1 } }, [mac]))
                .to.deep.equal({ phase: 'returning', inFlight: true, movingToDevice: { deviceId: mac.id, deviceName: mac.deviceName } });
            expect(resolveQaapCloudWebHandoffUiState({ state: 'cloud' })).to.equal(undefined);
        });
    });

    describe('notice state (sidebar notices)', () => {
        const linked = { linked: { login: 'octo', deviceName: 'My Mac', linkedAt: 1 } } as Partial<QaapCloudLinkStatus>;

        it('is empty off the desktop app and while everything works', async () => {
            const service = await ready(new TestHandoffService(linked));
            expect(service.getNoticeState()).to.deep.equal({ cloudUnreachable: false, linkRevoked: false });
            service.desktop = false;
            expect(service.getNoticeState()).to.deep.equal({ cloudUnreachable: false, linkRevoked: false });
        });

        it('says the cloud is unreachable only for a computer that was linked, and recovers with the next answer', async () => {
            const service = await ready(new TestHandoffService(linked));
            service.statusError = new Error('offline');
            let changes = 0;
            service.onDidChange(() => { changes++; });
            await service.refreshStatus();
            expect(service.getNoticeState().cloudUnreachable).to.equal(true);
            expect(changes).to.equal(1);
            service.statusError = undefined;
            await service.refreshStatus();
            expect(service.getNoticeState().cloudUnreachable).to.equal(false);
            expect(changes).to.equal(2);
        });

        it('says the cloud is unreachable when the main process answers with its cached link and reachable: false', async () => {
            const service = await ready(new TestHandoffService(linked));
            let changes = 0;
            service.onDidChange(() => { changes++; });
            service.statusExtra = { reachable: false };
            await service.refreshStatus();
            expect(service.getNoticeState().cloudUnreachable).to.equal(true);
            expect(service.isLinked()).to.equal(true);
            expect(changes).to.equal(1);
            service.statusExtra = {};
            await service.refreshStatus();
            expect(service.getNoticeState().cloudUnreachable).to.equal(false);
        });

        it('stays quiet when a computer that never linked cannot reach the cloud', async () => {
            const service = new TestHandoffService({});
            service.statusError = new Error('offline');
            await service.refreshStatus();
            expect(service.getNoticeState().cloudUnreachable).to.equal(false);
        });

        it('reports a link the cloud revoked', async () => {
            const service = await ready(new TestHandoffService({ revokedRemotely: true }));
            expect(service.getNoticeState().linkRevoked).to.equal(true);
        });

        it('keeps the last failure until a move succeeds', async () => {
            const service = await ready(new TestHandoffService(linked));
            (service as unknown as { setLastFailure(failure: { message: string }): void }).setLastFailure({ message: 'The branch is not on GitHub' });
            expect(service.getNoticeState().lastFailure?.message).to.equal('The branch is not on GitHub');
            expect(await service.moveToCloud(MOVE)).to.equal('moved');
            expect(service.getNoticeState().lastFailure).to.equal(undefined);
        });
    });
});
