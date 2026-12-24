// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { qaapPullRequestStageLabel, type QaapPullRequestStage, type QaapPullRequestStatus } from '@theia/qaap-shared-core/lib/common/qaap-pull-request-pill';
import { createStickyComposerPill, createStickyComposerPillIcon, createStickyComposerPillMenuItem, StickyComposerPillMenu, type StickyComposerPillMenuItem } from './qaap-sticky-composer-pill-menu';
import { ensureStickyComposerPillRow, pruneStickyComposerPillsOnlyHost, PULL_REQUEST_PILL_CLASS } from './qaap-sticky-composer-step-pill';
import type { TaskPullRequestConsentAction } from './qaap-task-pr-consent';

/** What the pill shows for a chat: its pull request, or the offer to open one for the work it finished. */
export interface QaapComposerPullRequest {
    readonly chatId: string;
    readonly status?: QaapPullRequestStatus;
    readonly create?: TaskPullRequestConsentAction;
}

export interface QaapComposerPullRequestPillDeps {
    composers(): readonly (HTMLElement | undefined)[];
    /** What the chat on screen has now. */
    current(): QaapComposerPullRequest | undefined;
    open(status: QaapPullRequestStatus): void;
    /** Each reports its own failure. */
    stop(chatId: string): void;
    retry(chatId: string): void;
    setMergeWhenReady(chatId: string, enabled: boolean): void;
    signIn(): void;
}

const STAGE_ICON: Readonly<Record<QaapPullRequestStage, string>> = {
    'open': 'codicon-git-pull-request', 'checking': 'codicon-sync codicon-modifier-spin', 'fixing': 'codicon-sync codicon-modifier-spin',
    'review': 'codicon-eye', 'ready': 'codicon-pass', 'failed': 'codicon-error', 'conflict': 'codicon-warning', 'needs-you': 'codicon-question', 'sign-in': 'codicon-github',
    'merged': 'codicon-git-merge', 'closed': 'codicon-git-pull-request-closed',
};

/**
 * The pull request of the open chat, from "Create PR" to merged, as one pill of its composer. Its menu has what can be done
 * with it at that point.
 */
export class QaapComposerPullRequestPill {

    protected readonly menu = new StickyComposerPillMenu(() => nls.localize('qaap/pullRequestPill/label', 'Pull request'), menu => this.fillMenu(menu));

    constructor(protected readonly deps: QaapComposerPullRequestPillDeps) { }

    render(): void {
        const shown = this.deps.current();
        const model = shown?.status || shown?.create ? shown : undefined;
        for (const root of this.deps.composers()) {
            root?.querySelectorAll<HTMLElement>('.theia-mobile-projects-sticky-composer-inner').forEach(wrap => this.renderPill(wrap, model));
        }
        this.menu.refresh(model && this.menuKey(model));
    }

    /** The menu of an offer is not the menu of the pull request that came of it. */
    protected menuKey(model: QaapComposerPullRequest): string {
        const { status } = model;
        return `${model.chatId}#${status ? `${status.owner}/${status.repo}#${status.number}` : 'create'}`;
    }

    protected renderPill(wrap: HTMLElement, model: QaapComposerPullRequest | undefined): void {
        const existing = wrap.querySelector<HTMLButtonElement>(`.${PULL_REQUEST_PILL_CLASS}`);
        const card = wrap.querySelector<HTMLElement>(':scope > .theia-mobile-projects-sticky-composer-card');
        const row = model && card ? ensureStickyComposerPillRow(wrap, card) : undefined;
        if (!model || !row) {
            if (existing) {
                existing.remove();
                pruneStickyComposerPillsOnlyHost(wrap);
            }
            return;
        }
        const pill = existing ?? createStickyComposerPill(PULL_REQUEST_PILL_CLASS, own => {
            const current = this.deps.current();
            if (current) {
                this.menu.toggle(own, this.menuKey(current));
            }
        });
        const { status } = model;
        const stage = status && qaapPullRequestStageLabel(status);
        const text = status ? [`#${status.number}`, stage].filter(Boolean).join(' · ') : nls.localize('qaap/mobileProjects/createPullRequest', 'Create PR');
        const print = `${status?.stage ?? 'create'}|${text}`;
        // Called on every tick of the chat: an unchanged pill keeps its nodes.
        if (pill.dataset.print !== print) {
            pill.dataset.print = print;
            pill.dataset.stage = status?.stage ?? 'create';
            const label = document.createElement('span');
            label.textContent = text;
            pill.replaceChildren(createStickyComposerPillIcon(status ? STAGE_ICON[status.stage] : 'codicon-git-pull-request'), label);
            pill.title = status ? nls.localize('qaap/pullRequestPill/title', 'Pull request {0}', text) : text;
            pill.setAttribute('aria-label', pill.title);
        }
        if (pill.parentElement !== row) {
            const changes = row.querySelector(':scope > .theia-mobile-sticky-composer-changes-group');
            if (changes) {
                changes.after(pill);
            } else {
                row.prepend(pill);
            }
        }
    }

    protected fillMenu(menu: HTMLElement): void {
        const model = this.deps.current();
        const items = model ? this.items(model) : [];
        const print = JSON.stringify(items);
        // An unchanged menu keeps its nodes and its focus.
        if (menu.dataset.print !== print) {
            menu.dataset.print = print;
            menu.replaceChildren(...items.map(createStickyComposerPillMenuItem));
        }
    }

    protected items({ chatId, status, create }: QaapComposerPullRequest): StickyComposerPillMenuItem[] {
        if (!status) {
            return create ? [
                {
                    label: nls.localize('qaap/pullRequestPill/createOnce', 'Only for this task'),
                    detail: nls.localize('qaap/pullRequestPill/createOnceDetail', 'Opens it on {0}. Later changes of this task go to the same one.', create.repository),
                    iconClass: 'codicon-git-pull-request',
                    onSelect: () => { create.allow('task').catch(() => undefined); },
                },
                {
                    label: nls.localize('qaap/pullRequestPill/createAlways', 'Always in this project'),
                    detail: nls.localize('qaap/pullRequestPill/createAlwaysDetail', 'Every finished task opens its own, follows its checks and fixes what fails. You merge.'),
                    iconClass: 'codicon-sync',
                    onSelect: () => { create.allow('repository').catch(() => undefined); },
                },
            ] : [];
        }
        const items: StickyComposerPillMenuItem[] = [{
            label: nls.localize('qaap/pullRequestPill/view', 'View pull request'), detail: this.explain(status), iconClass: 'codicon-git-pull-request',
            onSelect: () => this.deps.open(status),
        }];
        if (status.stage === 'sign-in') {
            items.push({ label: nls.localize('qaap/accountMenu/signInGithub', 'Sign in with GitHub'), iconClass: 'codicon-github', onSelect: () => this.deps.signIn() });
        }
        if (status.canRetry) {
            items.push({
                label: nls.localize('qaap/pullRequestPill/retry', 'Try to fix it again'), iconClass: 'codicon-refresh', onSelect: () => this.deps.retry(chatId),
            });
        }
        if (status.mergeWhenReady !== undefined) {
            const enabled = status.mergeWhenReady;
            items.push({
                label: nls.localize('qaap/pullRequestPill/mergeWhenReady', 'Merge when ready'),
                detail: nls.localize('qaap/pullRequestPill/mergeWhenReadyDetail', 'Qaap merges it by itself once every check passes. Only this one.'),
                checked: enabled,
                onSelect: () => this.deps.setMergeWhenReady(chatId, !enabled),
            });
        }
        if (status.watching) {
            items.push({
                label: nls.localize('qaap/pullRequestPill/stop', 'Stop watching'), iconClass: 'codicon-debug-stop', onSelect: () => this.deps.stop(chatId),
            });
        }
        return items;
    }

    /** Why it is where it is, and whose turn it is. */
    protected explain(status: QaapPullRequestStatus): string | undefined {
        switch (status.stage) {
            case 'checking': return nls.localize('qaap/pullRequestPill/explainChecking', 'Its checks are running.');
            case 'fixing': return nls.localize('qaap/pullRequestPill/explainFixing', 'The agent is fixing what failed.');
            case 'failed': return nls.localize('qaap/pullRequestPill/explainFailed', 'Some checks failed.');
            case 'review': return nls.localize('qaap/pullRequestPill/explainReview', 'All checks passed. The repository asks for a review or another rule before merging.');
            case 'ready': return status.mergeWhenReady ? nls.localize('qaap/pullRequestPill/explainMerging', 'All checks passed. Qaap is about to merge it.') : nls.localize('qaap/pullRequestPill/explainReady', 'All checks passed. Merging is up to you.');
            case 'conflict': return nls.localize('qaap/pullRequestPill/explainConflict', 'It has a conflict with its base branch.');
            case 'needs-you': return nls.localize('qaap/pullRequestPill/explainNeedsYou', 'The automatic fixes stopped. It needs you.');
            case 'sign-in': return nls.localize('qaap/pullRequestPill/explainSignIn', 'Qaap cannot follow it until you sign in to GitHub again.');
            default: return undefined;
        }
    }
}
