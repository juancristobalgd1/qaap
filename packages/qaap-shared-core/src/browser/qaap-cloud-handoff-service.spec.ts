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
import { QaapCloudHandoffRequestError, QaapCloudHandoffService, type QaapCloudHandoffMoveRequest } from './qaap-cloud-handoff-service';
import type { QaapCloudHandoffMoveChoice } from './qaap-cloud-handoff-dialogs';
import {
    canOfferQaapBringBack,
    canOfferQaapMoveToCloud,
    describeQaapCloudHandoffFailure,
    isQaapCloudHandoffComposerReadOnly,
    resolveQaapCloudHandoffUiState,
    resolveQaapCloudOpenUrl,
    resolveQaapCloudWebHandoffUiState,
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
    progress: string[] = [];
    stored = new Map<string, unknown>();

    constructor(status: Partial<QaapCloudLinkStatus> | undefined) {
        super();
        const fields = this as unknown as Record<string, unknown>;
        fields.linkService = status === undefined ? undefined : {
            getStatus: async () => ({ enabled: true, storageAvailable: true, cloudUrl: 'https://qaaq.dev', ...status }),
        };
        fields.storage = {
            getData: async (key: string, fallback: unknown) => this.stored.get(key) ?? fallback,
            setData: async (key: string, value: unknown) => { this.stored.set(key, value); },
        };
    }

    protected override isDesktop(): boolean {
        return this.desktop;
    }

    protected override async post<T>(path: string, body: object): Promise<T> {
        const state = this.stateOf({ id: 'conv-1' });
        const call: PostCall = { path, body: body as Record<string, unknown>, phaseDuring: state.phase, inFlightDuring: state.inFlight };
        this.posts.push(call);
        const reply = this.replies.shift();
        return (reply ? reply(call) : { ok: true, state: 'cloud', epoch: 1 }) as T;
    }

    protected override async promptLink(): Promise<void> {
        this.linkPrompts++;
    }

    protected override async confirmMove(preview: QaapLocalHandoffPreview): Promise<QaapCloudHandoffMoveChoice | undefined> {
        this.confirms.push(preview);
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

    protected override notifySuccess(message: string): void {
        this.successes.push(message);
    }

    protected override notifyFailure(error: unknown): void {
        this.failures.push(error);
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
        expect(changes).to.deep.equal(['conv-1', 'conv-1']);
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
});
