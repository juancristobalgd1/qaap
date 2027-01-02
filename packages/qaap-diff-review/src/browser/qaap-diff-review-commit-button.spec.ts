// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as React from '@theia/core/shared/react';
import type { QaapGitChangedFile } from '@theia/qaap-shared-core/lib/common/qaap-git-review';
import type { QaapPublishCommittedWork } from './qaap-git-push-pull-request';
import { clampChangesMenuShiftX, QaapDiffReviewWidget } from './qaap-diff-review-widget';

disableJSDOM();

/** Every React element below `node` (inclusive) that matches `predicate`; the tree is walked through `props.children`. */
function findElements(node: React.ReactNode, predicate: (element: React.ReactElement<Record<string, unknown>>) => boolean): React.ReactElement<Record<string, unknown>>[] {
    const found: React.ReactElement<Record<string, unknown>>[] = [];
    const visit = (child: React.ReactNode): void => {
        if (Array.isArray(child)) {
            child.forEach(visit);
            return;
        }
        if (!React.isValidElement<Record<string, unknown>>(child)) {
            return;
        }
        if (predicate(child)) {
            found.push(child);
        }
        visit(child.props.children as React.ReactNode);
    };
    visit(node);
    return found;
}

interface CommitButtonProbe {
    openMenu?: string;
    renderAgentCommitControls(disabled: boolean): React.ReactNode;
    rootFsPath: string | undefined;
    bulkActionsEnabled: boolean;
    files: QaapGitChangedFile[];
    uncommittedTaskFileCount: number | undefined;
    prReadiness?: { canCreatePr: boolean; aheadCount: number };
    publishProvider?: () => QaapPublishCommittedWork | undefined;
    resolvePublish(): QaapPublishCommittedWork | undefined;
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

    it('offers to publish only committed work, when the Work Hub has something to publish', () => {
        const create: QaapPublishCommittedWork = { label: 'Create PR', run: async () => undefined };
        const ready = { uncommittedTaskFileCount: 0, prReadiness: { canCreatePr: true, aheadCount: 1 }, publishProvider: () => create };
        expect(probe(ready).resolvePublish()).to.equal(create);
        expect(probe({ ...ready, uncommittedTaskFileCount: 1 }).resolvePublish()).to.equal(undefined);
        expect(probe({ ...ready, uncommittedTaskFileCount: undefined }).resolvePublish()).to.equal(undefined);
        expect(probe({ ...ready, prReadiness: undefined }).resolvePublish()).to.equal(undefined);
        expect(probe({ ...ready, publishProvider: () => undefined }).resolvePublish()).to.equal(undefined);
        expect(probe({ ...ready, publishProvider: undefined }).resolvePublish()).to.equal(undefined);
    });

    it('offers Create draft PR in a menu beside Create PR only when the publish action has a draft run', () => {
        const ready = { uncommittedTaskFileCount: 0, prReadiness: { canCreatePr: true, aheadCount: 1 } };
        const create: QaapPublishCommittedWork = { label: 'Create PR', run: async () => undefined };
        const isPublishMenuTrigger = (element: React.ReactElement<Record<string, unknown>>): boolean => element.props['aria-label'] === 'Pull request options';

        expect(findElements(probe({ ...ready, publishProvider: () => create }).renderAgentCommitControls(false), isPublishMenuTrigger)).to.have.length(0);

        const drafted = { label: 'Create PR', run: async () => undefined, runDraft: async () => undefined };
        expect(findElements(probe({ ...ready, publishProvider: () => drafted }).renderAgentCommitControls(false), isPublishMenuTrigger)).to.have.length(1);
    });

    it('never offers the draft menu for Push to #N, even when the pull request has commits to push', () => {
        const pushTo = { label: 'Push to #12', run: async () => undefined };
        const ready = { uncommittedTaskFileCount: 0, prReadiness: { canCreatePr: true, aheadCount: 1 }, publishProvider: () => pushTo };
        expect(findElements(probe(ready).renderAgentCommitControls(false), element => element.props['aria-label'] === 'Pull request options')).to.have.length(0);
    });

    it('lists Create draft PR in the open menu of a draft-capable publish action', () => {
        const drafted = { label: 'Create PR', run: async () => undefined, runDraft: async () => undefined };
        const tree = probe({
            uncommittedTaskFileCount: 0,
            prReadiness: { canCreatePr: true, aheadCount: 1 },
            publishProvider: () => drafted,
            openMenu: 'publish',
        }).renderAgentCommitControls(false);
        const items = findElements(tree, element => element.props.className === 'qaap-agent-changes-menu-item');
        expect(items.map(item => item.props.children)).to.deep.equal(['Create draft PR']);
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

describe('clampChangesMenuShiftX', () => {
    it('does not move a menu that already fits inside the panel and viewport', () => {
        expect(clampChangesMenuShiftX({ left: 1043, right: 1272 }, { left: 801, right: 1280 }, 1280)).to.equal(0);
    });

    it('keeps a wrapped Commit menu inside a narrow 319 px desktop panel without overflowing right', () => {
        const panel = { left: 961, right: 1280 };
        const menu = { left: 911.7, right: 1141.7 };
        const shift = clampChangesMenuShiftX(menu, panel, 1280);
        expect(menu.left + shift).to.be.at.least(panel.left + 7);
        expect(menu.right + shift).to.be.at.most(panel.right - 7);
    });

    it('keeps a wrapped Create PR menu inside a 390 px mobile viewport', () => {
        const panel = { left: 0, right: 390 };
        const menu = { left: -96.3, right: 133.7 };
        const shift = clampChangesMenuShiftX(menu, panel, 390);
        expect(menu.left + shift).to.be.at.least(7);
        expect(menu.right + shift).to.be.at.most(383);
    });

    it('pulls a menu overflowing the right edge back inside the panel', () => {
        const panel = { left: 961, right: 1280 };
        const menu = { left: 1117.7, right: 1347.7 };
        const shift = clampChangesMenuShiftX(menu, panel, 1280);
        expect(menu.left + shift).to.be.at.least(panel.left + 7);
        expect(menu.right + shift).to.be.at.most(panel.right - 7);
    });

    it('pins the left edge readable when the menu is wider than the panel', () => {
        const panel = { left: 0, right: 200 };
        const menu = { left: -40, right: 190 };
        const shift = clampChangesMenuShiftX(menu, panel, 200);
        expect(menu.left + shift).to.equal(8);
    });
});
