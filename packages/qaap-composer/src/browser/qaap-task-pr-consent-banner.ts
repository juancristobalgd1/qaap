// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { taskPullRequestAwaitsConsent } from '@theia/qaap-shared-core/lib/common/qaap-task-pull-request';

export const TASK_PR_CONSENT_BANNER_CLASS = 'theia-mobile-sticky-composer-task-pr-consent';

/**
 * Questions answered from the confirmation (`<conversation>|<owner/repo>`). Allow answers with the conversation as it was
 * before the pull request sync, still `awaiting-consent`; without this the next refresh would ask again.
 * Forgotten once the conversation stops waiting, so a later question (another repository) is asked.
 */
const answeredConsentKeys = new Set<string>();

/** Test seam: forgets the answered questions. */
export function resetTaskPullRequestConsentAnswers(): void {
    answeredConsentKeys.clear();
}

/** Input of {@link resolveTaskPullRequestConsentAction}. */
export interface TaskPullRequestConsentActionInput {
    readonly summary: Pick<QaapAgentConversationSummaryDTO, 'id' | 'taskPullRequest' | 'taskPullRequestEnabled'>;
    /** Answers the question (`POST …/task-pull-request/consent`); rejects when it failed. */
    readonly respond: (allow: boolean) => Promise<void>;
}

/**
 * "Create PR & watch CI" in the composer's Changes menu. Selecting it only opens the confirmation for the displayed
 * repository: publication still needs the explicit answer there.
 */
export interface TaskPullRequestConsentMenuAction {
    /** `owner/repo` the pull request would be opened on. */
    readonly repository: string;
    /** `<conversation>|<owner/repo>`: changes when the question changes, so menus re-render. */
    readonly key: string;
    /** Opens the confirmation next to `anchor` (the menu button that offered the action). */
    readonly onSelect: (anchor: HTMLElement) => void;
    /**
     * Answers the question from any surface (the composer card, the confirmation). Resolves once the answer is recorded
     * and rejects when the request failed; the caller reports the error and keeps the question answerable.
     */
    readonly respond: (allow: boolean) => Promise<void>;
}

/** True while the task pull request is ready and only the owner's one-time consent is missing. */
export function taskPullRequestConsentPending(
    summary: Pick<QaapAgentConversationSummaryDTO, 'taskPullRequest' | 'taskPullRequestEnabled'> | undefined,
): boolean {
    return !!summary && summary.taskPullRequestEnabled !== false && taskPullRequestAwaitsConsent(summary.taskPullRequest);
}

/** The Changes-menu action while the question waits, else `undefined`. Call it on every composer refresh. */
export function resolveTaskPullRequestConsentAction(input: TaskPullRequestConsentActionInput): TaskPullRequestConsentMenuAction | undefined {
    if (!taskPullRequestConsentPending(input.summary)) {
        for (const answered of answeredConsentKeys) {
            if (answered.startsWith(`${input.summary.id}|`)) {
                answeredConsentKeys.delete(answered);
            }
        }
        return undefined;
    }
    const pr = input.summary.taskPullRequest!;
    const repository = `${pr.owner}/${pr.repo}`;
    const key = `${input.summary.id}|${repository}`;
    if (answeredConsentKeys.has(key)) {
        return undefined;
    }
    return {
        repository,
        key,
        onSelect: anchor => openTaskPullRequestConsentPopover(anchor, input, repository, key),
        respond: allowed => answerTaskPullRequestConsent(input, key, allowed),
    };
}

/** The question asked in the composer card and in the confirmation. */
export function taskPullRequestConsentQuestion(repository: string): string {
    return nls.localize('qaap/taskPullRequest/askTaskPr', 'Create a pull request for this task on {0}?', repository);
}

/** Records an answer: the question stops being offered once the request succeeded. Shared by every surface. */
function answerTaskPullRequestConsent(input: TaskPullRequestConsentActionInput, key: string, allowed: boolean): Promise<void> {
    return input.respond(allowed).then(() => {
        answeredConsentKeys.add(key);
    });
}

/** "Create PR & watch CI" (primary) or "Not now" button of the consent question. */
export function createTaskPullRequestConsentButton(doc: Document, allowed: boolean, repository: string): HTMLButtonElement {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = `${TASK_PR_CONSENT_BANNER_CLASS}-action${allowed ? ' theia-mod-primary' : ''}`;
    if (allowed) {
        button.textContent = nls.localize('qaap/mobileProjects/taskPrCreateWatch', 'Create PR & watch CI');
        button.title = nls.localize('qaap/mobileProjects/taskPrCreateWatchTitle',
            'Push this task’s changes to a separate branch on {0}, update its PR on later turns and follow checks.', repository);
    } else {
        button.textContent = nls.localize('qaap/mobileProjects/taskPrNotNow', 'Not now');
        button.title = nls.localize('qaap/mobileProjects/taskPrNotNowTitle', 'Do not open a pull request for this task.');
    }
    return button;
}

/** Shows the confirmation in the top layer, above `anchor`; at most one is open. */
function openTaskPullRequestConsentPopover(anchor: HTMLElement, input: TaskPullRequestConsentActionInput, repository: string, key: string): void {
    const doc = anchor.ownerDocument;
    const view = doc.defaultView ?? window;
    doc.querySelector(`.${TASK_PR_CONSENT_BANNER_CLASS}`)?.remove();
    const banner = doc.createElement('div');
    banner.className = TASK_PR_CONSENT_BANNER_CLASS;
    banner.id = `${TASK_PR_CONSENT_BANNER_CLASS}-popup-${input.summary.id}`;
    banner.dataset.consentKey = key;
    banner.setAttribute('popover', 'auto');
    banner.setAttribute('role', 'dialog');
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(360, view.innerWidth - 24);
    banner.style.left = `${Math.max(12, Math.min(rect.left, view.innerWidth - width - 12))}px`;
    banner.style.bottom = `${view.innerHeight - rect.top + 8}px`;
    banner.style.maxHeight = `${Math.max(0, rect.top - 20)}px`;
    const close = (): void => {
        if (typeof banner.hidePopover === 'function' && banner.matches(':popover-open')) {
            banner.hidePopover();
        }
        banner.remove();
    };
    banner.addEventListener('toggle', event => {
        if ((event as ToggleEvent).newState === 'closed') {
            banner.remove();
        }
    });
    const icon = doc.createElement('span');
    icon.className = `codicon codicon-git-pull-request ${TASK_PR_CONSENT_BANNER_CLASS}-icon`;
    icon.setAttribute('aria-hidden', 'true');
    const text = doc.createElement('span');
    text.className = `${TASK_PR_CONSENT_BANNER_CLASS}-text`;
    text.id = `${TASK_PR_CONSENT_BANNER_CLASS}-${input.summary.id}`;
    text.textContent = taskPullRequestConsentQuestion(repository);
    const detail = doc.createElement('span');
    detail.className = `${TASK_PR_CONSENT_BANNER_CLASS}-detail`;
    detail.textContent = nls.localize('qaap/taskPullRequest/taskScope', 'Later changes in this task will update the same PR.');
    text.append(detail);
    banner.setAttribute('aria-labelledby', text.id);
    const actions = doc.createElement('div');
    actions.className = `${TASK_PR_CONSENT_BANNER_CLASS}-actions`;
    const allow = createTaskPullRequestConsentButton(doc, true, repository);
    const notNow = createTaskPullRequestConsentButton(doc, false, repository);
    const answer = (allowed: boolean): void => {
        if (banner.classList.contains('theia-mod-busy')) {
            return;
        }
        banner.classList.add('theia-mod-busy');
        allow.disabled = true;
        notNow.disabled = true;
        answerTaskPullRequestConsent(input, key, allowed).then(
            () => {
                close();
            },
            () => {
                // The caller reported the error; leave the question answerable.
                banner.classList.remove('theia-mod-busy');
                allow.disabled = false;
                notNow.disabled = false;
            },
        );
    };
    allow.addEventListener('click', event => {
        event.stopPropagation();
        answer(true);
    });
    notNow.addEventListener('click', event => {
        event.stopPropagation();
        answer(false);
    });
    actions.append(allow, notNow);
    banner.append(icon, text, actions);
    doc.body.append(banner);
    if (typeof banner.showPopover === 'function') {
        banner.showPopover();
    } else {
        banner.classList.add('theia-mod-open');
    }
    allow.focus();
}
