// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { QaapGithubPullRequestTimelineEvent } from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import { renderGithubMarkdown } from './qaap-github-markdown';

/** Commits of one push shown before "Show N more". */
const VISIBLE_COMMITS = 5;

export interface QaapPullRequestTimelineViewOptions {
    readonly events: readonly QaapGithubPullRequestTimelineEvent[];
    /** Groups of commits the reader opened, by the text of their first commit; kept across refreshes by the caller. */
    readonly openedCommits: Set<string>;
    readonly createAvatar: (login: string | undefined, url: string | undefined) => HTMLElement;
    readonly formatTime: (iso: string) => string;
}

type TimelineEvent = QaapGithubPullRequestTimelineEvent;

/** Commits pushed one after another by the same person are one entry. */
export function groupPullRequestTimeline(events: readonly TimelineEvent[]): TimelineEvent[][] {
    const groups: TimelineEvent[][] = [];
    for (const event of events) {
        const last = groups[groups.length - 1];
        if (event.kind === 'committed' && last?.[0].kind === 'committed' && last[0].actor === event.actor) {
            last.push(event);
        } else {
            groups.push([event]);
        }
    }
    return groups;
}

/** The Timeline tab: what happened to a pull request, oldest first. */
export namespace QaapPullRequestTimelineView {

    export function create(options: QaapPullRequestTimelineViewOptions): HTMLElement {
        const list = document.createElement('ol');
        list.className = 'qaap-pr-timeline';
        for (const group of groupPullRequestTimeline(options.events)) {
            const event = group[0];
            const item = document.createElement('li');
            item.className = `qaap-pr-timeline-item theia-mod-${event.kind}`;
            if (event.reviewState) {
                item.classList.add(`theia-mod-${event.reviewState}`);
            }
            const marker = document.createElement('span');
            marker.className = `qaap-pr-timeline-marker codicon ${markerIcon(event)}`;
            marker.setAttribute('aria-hidden', 'true');
            const body = document.createElement('div');
            body.className = 'qaap-pr-timeline-body';
            if (event.kind === 'committed') {
                body.append(createLine(group[group.length - 1], describeCommits(group.length), options), createCommits(group, options));
            } else if (event.text && (event.kind === 'commented' || event.kind === 'reviewed')) {
                body.append(createCard(event, options));
            } else {
                body.append(createLine(event, describe(event), options));
            }
            item.append(marker, body);
            list.append(item);
        }
        return list;
    }

    function createLine(event: TimelineEvent, text: string, options: QaapPullRequestTimelineViewOptions): HTMLElement {
        const line = document.createElement('div');
        line.className = 'qaap-pr-timeline-line';
        if (event.actor) {
            const bot = /\[bot\]$/.test(event.actor);
            const actor = document.createElement('strong');
            actor.textContent = event.actor.replace(/\[bot\]$/, '');
            line.append(options.createAvatar(actor.textContent, event.actorAvatarUrl), actor);
            if (bot) {
                const tag = document.createElement('span');
                tag.className = 'qaap-pr-timeline-bot';
                tag.textContent = nls.localize('qaap/pullRequests/bot', 'bot');
                line.append(tag);
            }
        }
        const what = document.createElement('span');
        what.className = 'qaap-pr-timeline-what';
        what.textContent = text;
        line.append(what);
        const label = event.kind === 'labeled' || event.kind === 'unlabeled' ? event.text : undefined;
        if (label) {
            const chip = document.createElement('span');
            chip.className = 'qaap-pr-label';
            chip.textContent = label;
            line.append(chip);
        }
        if (event.createdAt) {
            const when = document.createElement(event.url ? 'a' : 'span');
            when.className = 'qaap-pr-timeline-when';
            when.textContent = options.formatTime(event.createdAt);
            when.title = new Date(event.createdAt).toLocaleString();
            if (event.url && when instanceof HTMLAnchorElement) {
                openOutside(when, event.url);
            }
            line.append(when);
        }
        return line;
    }

    function openOutside(link: HTMLAnchorElement, url: string): void {
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
    }

    function createCard(event: TimelineEvent, options: QaapPullRequestTimelineViewOptions): HTMLElement {
        const card = document.createElement('article');
        card.className = 'qaap-pr-timeline-card';
        const bubble = document.createElement('div');
        bubble.className = 'qaap-pr-timeline-bubble theia-mobile-work-hub-pull-request-description-text';
        renderGithubMarkdown(bubble, event.text!);
        card.append(createLine(event, describe(event), options), bubble);
        if (event.textTruncated && event.url) {
            const rest = document.createElement('a');
            rest.className = 'qaap-pr-timeline-rest';
            rest.textContent = nls.localize('qaap/pullRequests/readRest', 'Read the rest on GitHub');
            openOutside(rest, event.url);
            card.append(rest);
        }
        return card;
    }

    function createCommits(commits: readonly TimelineEvent[], options: QaapPullRequestTimelineViewOptions): HTMLElement {
        const list = document.createElement('ul');
        list.className = 'qaap-pr-timeline-commits';
        const draw = (visible: readonly TimelineEvent[]): void => list.replaceChildren(...visible.map(commit => {
            const row = document.createElement('li');
            const message = document.createElement(commit.url ? 'a' : 'span');
            message.textContent = commit.text ?? '';
            message.title = commit.text ?? '';
            if (commit.url && message instanceof HTMLAnchorElement) {
                openOutside(message, commit.url);
            }
            row.append(message);
            return row;
        }));
        const groupId = `${commits[0].createdAt ?? ''} ${commits[0].text ?? ''}`;
        if (commits.length <= VISIBLE_COMMITS + 1 || options.openedCommits.has(groupId)) {
            draw(commits);
            return list;
        }
        // The newest ones say where the work is now.
        draw(commits.slice(-VISIBLE_COMMITS));
        const more = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'qaap-pr-text-button';
        button.textContent = nls.localize('qaap/pullRequests/earlierCommits', 'Show {0} earlier commits', String(commits.length - VISIBLE_COMMITS));
        button.addEventListener('click', () => {
            options.openedCommits.add(groupId);
            draw(commits);
        });
        more.append(button);
        list.prepend(more);
        return list;
    }

    function markerIcon(event: TimelineEvent): string {
        switch (event.kind) {
            case 'committed': case 'head_ref_force_pushed': return 'codicon-git-commit';
            case 'commented': return 'codicon-comment';
            case 'reviewed': return event.reviewState === 'approved' ? 'codicon-check' : event.reviewState === 'changes_requested' ? 'codicon-request-changes' : 'codicon-eye';
            case 'labeled': case 'unlabeled': return 'codicon-tag';
            case 'merged': return 'codicon-git-merge';
            case 'closed': return 'codicon-git-pull-request-closed';
            case 'convert_to_draft': return 'codicon-git-pull-request-draft';
            case 'review_requested': return 'codicon-person-add';
            case 'renamed': return 'codicon-edit';
            default: return 'codicon-git-pull-request';
        }
    }

    function describeCommits(count: number): string {
        return count === 1
            ? nls.localize('qaap/pullRequests/tlCommitOne', 'pushed a commit')
            : nls.localize('qaap/pullRequests/tlCommitMany', 'pushed {0} commits', String(count));
    }

    function describe(event: TimelineEvent): string {
        switch (event.kind) {
            case 'commented': return nls.localize('qaap/pullRequests/tlCommented', 'commented');
            case 'reviewed': return event.reviewState === 'approved' ? nls.localize('qaap/pullRequests/tlApproved', 'approved these changes')
                : event.reviewState === 'changes_requested' ? nls.localize('qaap/pullRequests/tlChanges', 'requested changes')
                    : nls.localize('qaap/pullRequests/tlReviewed', 'reviewed');
            case 'labeled': return nls.localize('qaap/pullRequests/tlLabelAdded', 'added the label');
            case 'unlabeled': return nls.localize('qaap/pullRequests/tlLabelRemoved', 'removed the label');
            case 'merged': return nls.localize('qaap/pullRequests/tlMerged', 'merged this pull request');
            case 'closed': return nls.localize('qaap/pullRequests/tlClosed', 'closed this pull request');
            case 'reopened': return nls.localize('qaap/pullRequests/tlReopened', 'reopened this pull request');
            case 'review_requested': return nls.localize('qaap/pullRequests/tlReviewRequested', 'requested a review');
            case 'ready_for_review': return nls.localize('qaap/pullRequests/tlReady', 'marked this ready for review');
            case 'convert_to_draft': return nls.localize('qaap/pullRequests/tlDraft', 'converted this to a draft');
            case 'head_ref_force_pushed': return nls.localize('qaap/pullRequests/tlForcePushed', 'force-pushed the branch');
            case 'renamed': return nls.localize('qaap/pullRequests/tlRenamed', 'changed the title to {0}', event.text ?? '');
            default: return nls.localize('qaap/pullRequests/tlOpened', 'opened this pull request');
        }
    }
}
