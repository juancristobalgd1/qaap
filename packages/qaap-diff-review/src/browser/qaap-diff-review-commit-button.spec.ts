// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapGitChangedFile } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import { QaapDiffReviewWidget } from './qaap-diff-review-widget';

disableJSDOM();

interface CommitButtonProbe {
    rootFsPath: string | undefined;
    bulkActionsEnabled: boolean;
    files: QaapGitChangedFile[];
    uncommittedTaskFileCount: number | undefined;
    prReadiness?: { canCreatePr: boolean; aheadCount: number };
    createPullRequestProvider?: () => (() => Promise<unknown>) | undefined;
    resolveCreatePullRequest(): (() => Promise<unknown>) | undefined;
    commitButtonLabel(): string;
    commitButtonTitle(): string | undefined;
    readUncommittedTaskFileCount(root: string, taskFiles: readonly QaapGitChangedFile[], signal: AbortSignal): Promise<number | undefined>;
}

const file = (path: string, extra: Partial<QaapGitChangedFile> = {}): QaapGitChangedFile => ({ path, status: 'M', adds: 1, dels: 0, staged: false, ...extra });

const probe = (extra: Partial<CommitButtonProbe> = {}): CommitButtonProbe => Object.assign(
    Object.create(QaapDiffReviewWidget.prototype) as CommitButtonProbe,
    { rootFsPath: '/repos/acme/web', bulkActionsEnabled: true, files: [file('a.ts')], uncommittedTaskFileCount: 1 },
    extra,
);

describe('QaapDiffReviewWidget commit button', () => {

    it('reads "Approve & Commit" for the open workspace repository', () => {
        const widget = probe();
        expect(widget.commitButtonLabel()).to.equal('Approve & Commit');
        expect(widget.commitButtonTitle()).to.equal(undefined);
    });

    it('names the repository when it is not the open workspace (commits through the backend)', () => {
        const widget = probe({ bulkActionsEnabled: false });
        expect(widget.commitButtonLabel()).to.equal('Commit to web');
        expect(widget.commitButtonTitle()).to.contain('/repos/acme/web');
    });

    it('says "All committed" once no task file has uncommitted changes', () => {
        const widget = probe({ uncommittedTaskFileCount: 0 });
        expect(widget.commitButtonLabel()).to.equal('All committed');
        expect(widget.commitButtonTitle()).to.equal('Every change of this task is already committed.');
    });

    it('offers Create PR only for committed work that is ahead and that the Work Hub can publish', () => {
        const create = async (): Promise<void> => undefined;
        const ready = { uncommittedTaskFileCount: 0, prReadiness: { canCreatePr: true, aheadCount: 1 }, createPullRequestProvider: () => create };
        expect(probe(ready).resolveCreatePullRequest()).to.equal(create);
        expect(probe({ ...ready, uncommittedTaskFileCount: 1 }).resolveCreatePullRequest()).to.equal(undefined);
        expect(probe({ ...ready, uncommittedTaskFileCount: undefined }).resolveCreatePullRequest()).to.equal(undefined);
        expect(probe({ ...ready, prReadiness: { canCreatePr: false, aheadCount: 0 } }).resolveCreatePullRequest()).to.equal(undefined);
        expect(probe({ ...ready, createPullRequestProvider: () => undefined }).resolveCreatePullRequest()).to.equal(undefined);
        expect(probe({ ...ready, createPullRequestProvider: undefined }).resolveCreatePullRequest()).to.equal(undefined);
    });

    it('keeps the commit label while the uncommitted count is unknown', () => {
        expect(probe({ uncommittedTaskFileCount: undefined }).commitButtonLabel()).to.equal('Approve & Commit');
    });
});

describe('QaapDiffReviewWidget.readUncommittedTaskFileCount', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    const answer = (files: QaapGitChangedFile[] | undefined, ok = true): void => {
        globalThis.fetch = (async () => ({ ok, json: async () => ({ files }) })) as unknown as typeof fetch;
    };

    it('counts the task files that still differ from HEAD, renames included', async () => {
        answer([file('a.ts'), file('new-name.ts', { status: 'R', oldPath: 'old-name.ts' }), file('unrelated.ts')]);
        const count = await probe().readUncommittedTaskFileCount('/repos/acme/web',
            [file('a.ts'), file('b.ts'), file('new-name.ts', { oldPath: 'old-name.ts' })], new AbortController().signal);
        expect(count).to.equal(2);
    });

    it('is zero when everything the task changed is committed', async () => {
        answer([]);
        expect(await probe().readUncommittedTaskFileCount('/repos/acme/web', [file('a.ts')], new AbortController().signal)).to.equal(0);
    });

    it('is unknown (never blocks a commit) when the read fails', async () => {
        answer(undefined, false);
        expect(await probe().readUncommittedTaskFileCount('/repos/acme/web', [file('a.ts')], new AbortController().signal)).to.equal(undefined);
        globalThis.fetch = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
        expect(await probe().readUncommittedTaskFileCount('/repos/acme/web', [file('a.ts')], new AbortController().signal)).to.equal(undefined);
    });
});
