// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapGitChangedFile, QaapGitPrReadiness } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { QaapDiffReviewChangesTimeoutError, runQaapDiffReviewChangesRequest } from './qaap-diff-review-changes-request';
import { QaapDiffReviewWidget, type QaapDiffReviewRepositoryContext } from './qaap-diff-review-widget';
import type { QaapPublishCommittedWork } from './qaap-git-push-pull-request';

disableJSDOM();

/** A request that never answers, like a hung backend `/changes` call; records whether it was aborted. */
const hungRequest = (record: { aborted: boolean }) => (signal: AbortSignal): Promise<never> => new Promise<never>(() => {
    signal.addEventListener('abort', () => { record.aborted = true; });
});

describe('runQaapDiffReviewChangesRequest', () => {
    it('rejects with a recoverable timeout error and aborts a request that never answers', async () => {
        const record = { aborted: false };
        const error = await runQaapDiffReviewChangesRequest(hungRequest(record), 20).then(() => undefined, (e: unknown) => e);
        expect(error).to.be.instanceOf(QaapDiffReviewChangesTimeoutError);
        expect((error as Error).message).to.equal("Couldn't check the workspace changes. Try again.");
        expect(record.aborted).to.equal(true);
    });

    it('rejects at once when a newer refresh supersedes it', async () => {
        const record = { aborted: false };
        const supersede = new AbortController();
        const pending = runQaapDiffReviewChangesRequest(hungRequest(record), 60_000, supersede.signal);
        supersede.abort();
        const error = await pending.then(() => undefined, (e: unknown) => e);
        expect(error).to.be.instanceOf(QaapDiffReviewChangesTimeoutError);
        expect(record.aborted).to.equal(true);
    });

    it('resolves with the response and keeps request errors as they are', async () => {
        expect(await runQaapDiffReviewChangesRequest(async () => 42, 1_000)).to.equal(42);
        const failure = new Error('changes request failed (410)');
        const error = await runQaapDiffReviewChangesRequest(async () => { throw failure; }, 1_000).then(() => undefined, (e: unknown) => e);
        expect(error).to.equal(failure);
    });
});

describe('QaapDiffReviewWidget refresh with a hung changes request', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    interface RefreshProbe {
        rootFsPath: string | undefined;
        repositoryContext: unknown;
        changesRequestTimeoutMs: number;
        refreshRequestSerial: number;
        files: unknown[];
        loadingChanges: boolean;
        error: string | undefined;
        requestedScope: unknown;
        baselineFallback: boolean;
        update(): void;
        refresh(): Promise<void>;
        showsEmptyError(): boolean;
        statusMessage(): string;
    }

    const probe = (): RefreshProbe => {
        const widget = Object.create(QaapDiffReviewWidget.prototype) as RefreshProbe;
        widget.rootFsPath = '/workspace/repos/users/alice/acme/web';
        widget.repositoryContext = { rootUri: 'file:///workspace/repos/users/alice/acme/web' };
        widget.changesRequestTimeoutMs = 20;
        widget.refreshRequestSerial = 0;
        widget.files = [];
        widget.loadingChanges = false;
        widget.error = undefined;
        widget.requestedScope = undefined;
        widget.baselineFallback = false;
        widget.update = () => { /* no DOM in this probe */ };
        return widget;
    };

    it('ends in the error state with a retry, not the "Checking workspace changes…" spinner', async () => {
        const record = { aborted: false };
        globalThis.fetch = ((_url: string, init?: RequestInit) => hungRequest(record)(init!.signal!)) as typeof fetch;
        const widget = probe();
        await widget.refresh();
        expect(widget.loadingChanges).to.equal(false);
        expect(widget.error).to.equal("Couldn't check the workspace changes. Try again.");
        expect(widget.showsEmptyError()).to.equal(true);
        expect(widget.statusMessage()).to.equal('');
        expect(record.aborted).to.equal(true);
    });

    it('never lets a superseded refresh overwrite the newer one', async () => {
        let call = 0;
        globalThis.fetch = ((_url: string, init?: RequestInit) => {
            call++;
            if (call === 1) {
                return hungRequest({ aborted: false })(init!.signal!);
            }
            return Promise.resolve(new Response(JSON.stringify({ files: [{ path: 'a.ts', status: 'M', adds: 1, dels: 0, staged: false }] })));
        }) as typeof fetch;
        const widget = probe();
        (widget as unknown as { selectFile(path: string): Promise<void> }).selectFile = async () => { /* no diff pane */ };
        const stale = widget.refresh();
        const fresh = widget.refresh();
        await Promise.all([stale, fresh]);
        expect(widget.error).to.equal(undefined);
        expect(widget.loadingChanges).to.equal(false);
        expect(widget.files).to.have.length(1);
    });
});

describe('QaapDiffReviewWidget repository context switches', () => {

    const changed = (path: string): QaapGitChangedFile => ({ path, status: 'M', adds: 1, dels: 0, staged: false });
    const taskA: QaapDiffReviewRepositoryContext = { rootUri: 'file:///repos/acme', rootFsPath: '/repos/acme', isActiveWorkspace: true, baselineCommit: 'base-a', conversationId: 'conv-a' };
    const taskB: QaapDiffReviewRepositoryContext = { rootUri: 'file:///repos/acme', rootFsPath: '/repos/acme', isActiveWorkspace: true, baselineCommit: 'base-b', conversationId: 'conv-b' };

    interface ContextProbe {
        repositoryContext: QaapDiffReviewRepositoryContext | undefined;
        rootFsPath: string | undefined;
        files: QaapGitChangedFile[];
        selectedPath: string | undefined;
        uncommittedTaskFileCount: number | undefined;
        prReadiness: QaapGitPrReadiness | undefined;
        loadingChanges: boolean;
        pendingFocusPath: string | undefined;
        publishProvider: ((readiness: QaapGitPrReadiness) => QaapPublishCommittedWork | undefined) | undefined;
        onReviewStatsChange: ((stats: { fileCount: number; adds: number; dels: number; pending: number }) => void) | undefined;
        baselineFallback: boolean;
        requestedScope: unknown;
        agentFilesCollapsedByUser: boolean;
        agentExpandAllCapped: boolean;
        setRepositoryContext(context: QaapDiffReviewRepositoryContext | undefined): void;
        resolvePublish(): QaapPublishCommittedWork | undefined;
        trackRepository(): void;
        update(): void;
    }

    /** The widget showing task A: one changed file, committed, ready to publish. */
    const probe = (): ContextProbe => {
        const widget = Object.create(QaapDiffReviewWidget.prototype) as ContextProbe;
        widget.repositoryContext = taskA;
        widget.rootFsPath = taskA.rootFsPath;
        widget.files = [changed('a.ts')];
        widget.selectedPath = 'a.ts';
        widget.uncommittedTaskFileCount = 0;
        widget.prReadiness = { canCreatePr: true, aheadCount: 1 };
        widget.loadingChanges = false;
        widget.pendingFocusPath = undefined;
        widget.publishProvider = () => ({ label: 'Create PR', run: async () => undefined });
        widget.onReviewStatsChange = undefined;
        widget.baselineFallback = false;
        widget.requestedScope = undefined;
        widget.agentFilesCollapsedByUser = false;
        widget.agentExpandAllCapped = false;
        widget.trackRepository = () => { /* no SCM provider in this probe */ };
        widget.update = () => { /* no DOM in this probe */ };
        return widget;
    };

    it('a switch to another task empties the list and the publish offer of the previous one', () => {
        const widget = probe();
        widget.setRepositoryContext(taskB);
        expect(widget.files).to.deep.equal([]);
        expect(widget.selectedPath).to.equal(undefined);
        expect(widget.prReadiness).to.equal(undefined);
        expect(widget.uncommittedTaskFileCount).to.equal(undefined);
        expect(widget.loadingChanges).to.equal(true);
        expect(widget.resolvePublish()).to.equal(undefined);
    });

    it('the same task read again with another baseline keeps its list on screen', () => {
        const widget = probe();
        widget.setRepositoryContext({ ...taskA, baselineCommit: 'base-a-2' });
        expect(widget.files).to.have.length(1);
        expect(widget.loadingChanges).to.equal(false);
        expect(widget.prReadiness).to.deep.equal({ canCreatePr: true, aheadCount: 1 });
    });

    it('a switch publishes no review stats and keeps a focus request made before it', () => {
        const widget = probe();
        const stats: Array<{ fileCount: number; adds: number; dels: number; pending: number }> = [];
        widget.onReviewStatsChange = value => stats.push(value);
        widget.pendingFocusPath = 'src/new.ts';
        widget.setRepositoryContext(taskB);
        expect(stats).to.deep.equal([]);
        expect(widget.pendingFocusPath).to.equal('src/new.ts');
    });
});

describe('QaapDiffReviewWidget failed changes read', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('a failed read stops offering to publish what the last good read showed', async () => {
        globalThis.fetch = (async () => new Response('{"error":"git failed"}', { status: 500 })) as unknown as typeof fetch;
        const widget = Object.create(QaapDiffReviewWidget.prototype) as {
            rootFsPath: string | undefined;
            repositoryContext: QaapDiffReviewRepositoryContext | undefined;
            changesRequestTimeoutMs: number;
            refreshRequestSerial: number;
            files: QaapGitChangedFile[];
            uncommittedTaskFileCount: number | undefined;
            prReadiness: QaapGitPrReadiness | undefined;
            publishProvider: () => QaapPublishCommittedWork | undefined;
            loadingChanges: boolean;
            error: string | undefined;
            requestedScope: unknown;
            baselineFallback: boolean;
            update(): void;
            refresh(): Promise<void>;
            resolvePublish(): QaapPublishCommittedWork | undefined;
        };
        const context: QaapDiffReviewRepositoryContext = { rootUri: 'file:///repos/acme', rootFsPath: '/repos/acme', isActiveWorkspace: true, conversationId: 'conv-a' };
        widget.rootFsPath = context.rootFsPath;
        widget.repositoryContext = context;
        widget.changesRequestTimeoutMs = 1_000;
        widget.refreshRequestSerial = 0;
        widget.files = [{ path: 'a.ts', status: 'M', adds: 1, dels: 0, staged: false }];
        widget.uncommittedTaskFileCount = 0;
        widget.prReadiness = { canCreatePr: true, aheadCount: 1 };
        widget.publishProvider = () => ({ label: 'Create PR', run: async () => undefined });
        widget.loadingChanges = false;
        widget.error = undefined;
        widget.requestedScope = undefined;
        widget.baselineFallback = false;
        widget.update = () => { /* no DOM in this probe */ };
        expect(widget.resolvePublish()).to.not.equal(undefined);

        await widget.refresh();

        expect(widget.error).to.be.a('string');
        expect(widget.prReadiness).to.equal(undefined);
        expect(widget.resolvePublish()).to.equal(undefined);
    });
});
