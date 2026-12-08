// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import { QaapDiffReviewChangesTimeoutError, runQaapDiffReviewChangesRequest } from './qaap-diff-review-changes-request';
import { QaapDiffReviewWidget } from './qaap-diff-review-widget';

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
