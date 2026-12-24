// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { expect } from 'chai';
import type { MobileProjectTaskView } from '@theia/qaap-shared-core/lib/browser/mobile-projects-active-tasks';
import type { QaapAgentApprovalRequestDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { QaapChatWorkList, type QaapChatWorkListDeps } from './qaap-chat-work-list';
disableJSDOM();

describe('QaapChatWorkList', () => {

    let disable: () => void;
    before(() => { disable = enableJSDOM(); });
    after(() => disable());

    const chat = { id: 'chat', messages: [{ role: 'user', taskId: 'turn' }] } as unknown as QaapAgentConversationDTO;
    let summaries: QaapAgentConversationSummaryDTO[];
    let approvals: QaapAgentApprovalRequestDTO[];
    let tasks: MobileProjectTaskView[];
    let openedTasks: string[];
    let host: HTMLElement;
    let list: QaapChatWorkList;
    let deps: QaapChatWorkListDeps;

    const add = (id: string, state: string, extra: Partial<QaapAgentConversationSummaryDTO>): void => {
        summaries.push({ id, title: id, cwd: `/w/${id}`, status: state === 'running' ? 'streaming' : 'idle', updatedAt: summaries.length, state, ...extra } as never);
    };
    const rows = (): string[] => [...document.querySelectorAll('.qaap-composer-pill-menu .qaap-transcript-thread-report-row')]
        .map(row => [...row.children].map(child => child.textContent).filter(Boolean).join('|'));
    const head = (): HTMLElement | undefined => host.querySelector<HTMLElement>('.qaap-chat-work-pill') ?? undefined;
    const headText = (): string => [...head()!.children].map(child => child.textContent).filter(Boolean).join(' · ');

    beforeEach(() => {
        summaries = [];
        approvals = [];
        tasks = [];
        openedTasks = [];
        host = document.createElement('div');
        host.innerHTML = '<div class="theia-mobile-projects-sticky-composer-inner"><div class="theia-mobile-projects-sticky-composer-card"></div></div>';
        document.body.append(host);
        deps = {
            composers: () => [host, undefined],
            openChat: () => chat,
            summaries: () => summaries,
            approvals: () => approvals,
            taskState: summary => (summary as unknown as { state: string }).state,
            projectName: summary => summary.id === 'far' ? 'api' : 'web',
            childTasks: id => id === 'turn' ? tasks : [],
            openTask: id => openedTasks.push(id),
        };
        list = new QaapChatWorkList(deps);
    });

    afterEach(() => {
        list.render(undefined);
        host.remove();
    });

    it('is not there while the chat has started nothing', () => {
        add('other', 'running', { openedFromId: 'x' });
        add('old', 'completed', { openedFromId: 'chat', archived: true });
        add('step', 'running', { parentConversationId: 'chat', taskPlanSubtaskId: 's' });
        list.render(chat);
        expect(head()).to.equal(undefined);
    });

    it('does not call finished what ended by asking the user', () => {
        add('asks', 'needs-input', { openedFromId: 'chat' });
        list.render(chat);
        expect(headText()).to.equal('1 thread · 1 waiting for you');
    });

    it('is a pill over the composer that says what there is and how it goes, and opens the list', () => {
        add('done', 'completed', { openedFromId: 'chat' });
        add('far', 'running', { openedFromId: 'chat' });
        add('helper', 'running', { parentConversationId: 'chat' });
        approvals = [{ conversationId: 'far' } as QaapAgentApprovalRequestDTO];
        list.render(chat);
        expect(head()!.closest('.theia-mobile-sticky-composer-changes-pill-host')?.nextElementSibling?.className).to.equal('theia-mobile-projects-sticky-composer-card');
        expect(headText()).to.equal('2 threads, 1 subagent · 1 waiting for you · 1 working');
        expect(rows()).to.deep.equal([]);
        head()!.click();
        expect(rows()).to.deep.equal(['far|api · Needs you', 'helper|Subagent · Working', 'done|web · Finished']);
        expect(head()!.getAttribute('aria-expanded')).to.equal('true');
    });

    it('closes its list with the pill, Escape, a tap outside and another chat', () => {
        add('thread', 'running', { openedFromId: 'chat' });
        list.render(chat);
        const closers: (() => void)[] = [
            () => head()!.click(),
            () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
            () => document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true })),
            () => list.render({ ...chat, id: 'other' }),
        ];
        for (const close of closers) {
            list.render(chat);
            head()!.click();
            expect(rows()).to.have.length(1);
            close();
            expect(rows()).to.have.length(0);
        }
        expect(head()).to.equal(undefined);
    });

    it('does not say that a subagent waits for the user when it asked the chat that started it', () => {
        add('helper', 'needs-input', { parentConversationId: 'chat' });
        list.render(chat);
        expect(headText()).to.equal('1 subagent');
        head()!.click();
        expect(rows()).to.deep.equal(['helper|Subagent · Blocked']);
        approvals = [{ conversationId: 'helper' } as QaapAgentApprovalRequestDTO];
        list.render(chat);
        expect(headText()).to.equal('1 subagent · 1 waiting for you');
        expect(rows()).to.deep.equal(['helper|Subagent · Needs you']);
    });

    it('leaves its nodes alone while nothing changes, and goes when there is nothing left', () => {
        add('thread', 'running', { openedFromId: 'chat' });
        list.render(chat);
        const before = head();
        list.render(chat);
        expect(head()).to.equal(before);
        summaries = [];
        list.render(chat);
        expect(head()).to.equal(undefined);
    });

    it('follows a change of order alone, and one that still finishes counts as working', () => {
        add('a', 'completed', { openedFromId: 'chat', updatedAt: 1 });
        add('b', 'completed', { openedFromId: 'chat', updatedAt: 2 });
        list.render(chat);
        head()!.click();
        expect(rows()).to.deep.equal(['b|web · Finished', 'a|web · Finished']);
        summaries[0] = { ...summaries[0], updatedAt: 3 };
        list.render(chat);
        expect(rows()).to.deep.equal(['a|web · Finished', 'b|web · Finished']);
        summaries[1] = { ...summaries[1], status: 'settled' };
        list.render(chat);
        expect(rows()).to.deep.equal(['b|web · Working', 'a|web · Finished']);
    });

    it('lists the tasks that have no conversation, and never a subagent twice', () => {
        add('helper', 'completed', { parentConversationId: 'chat', worktreeBranch: 'b' });
        tasks = [
            { id: 't1', title: 'behind the subagent', cwd: '/w/helper', state: 'completed', createdAt: 1 },
            { id: 't2', title: 'qaap-task', cwd: '/w', state: 'failed', createdAt: 2 },
        ] as MobileProjectTaskView[];
        list.render(chat);
        expect(headText()).to.equal('2 subagents');
        head()!.click();
        expect(rows()).to.deep.equal(['qaap-task|Subagent · Failed', 'helper|Subagent · Finished']);
        document.querySelector<HTMLElement>('.qaap-composer-pill-menu .qaap-transcript-thread-report-row')!.click();
        expect(openedTasks).to.deep.equal(['t2']);
    });

    it('opens what a subagent answered over the chat with the list open behind; its button opens the conversation', () => {
        add('helper', 'completed', { parentConversationId: 'chat' });
        list = new QaapChatWorkList({ ...deps, renderMarkdown: (target, markdown) => { target.textContent = markdown; } });
        list.render(chat);
        head()!.click();
        const [row, open] = [...document.querySelectorAll<HTMLElement>('.qaap-composer-pill-menu .qaap-work-output button')];
        row.click();
        const view = document.querySelector<HTMLElement>('.qaap-work-output-full')!;
        view.querySelector('.qaap-work-output-body')!.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
        document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect([view.isConnected, open.isConnected]).to.deep.equal([false, true]);
        expect(open.title).to.equal('Open in another tab');
        open.click();
        expect(document.querySelector('.qaap-composer-pill-menu')).to.equal(null); // eslint-disable-line no-null/no-null
    });

    it('does not take another task for the one of a subagent that only reads, in the same folder', () => {
        add('reader', 'completed', { parentConversationId: 'chat', cwd: '/w' });
        tasks = [
            { id: 't1', title: 'reader', cwd: '/w', state: 'completed', createdAt: 1 },
            { id: 't2', title: 'qaap-task', cwd: '/w', state: 'running', createdAt: 2 },
        ] as MobileProjectTaskView[];
        list.render(chat);
        head()!.click();
        expect(rows()).to.deep.equal(['qaap-task|Subagent · Working', 'reader|Subagent · Finished']);
    });

    it('says what the work changed and its pull request, and follows them', () => {
        add('thread', 'completed', { openedFromId: 'chat', linesAdded: 12, linesRemoved: 0 });
        add('landed', 'completed', { openedFromId: 'chat', updatedAt: -1, linkedPullRequest: { owner: 'a', repo: 'b', number: 7, state: 'merged' } });
        list.render(chat);
        head()!.click();
        expect(rows()).to.deep.equal(['thread|web · Finished|+12', 'landed|web · Finished|#7 Merged']);
        summaries[0] = { ...summaries[0], taskPullRequest: { owner: 'a', repo: 'b', number: 9 } as never };
        list.render(chat);
        expect(rows()[0]).to.equal('thread|web · Finished|+12|#9');
    });

    it('says when the work ended with its checks red', () => {
        add('thread', 'completed_with_warnings', { openedFromId: 'chat' });
        tasks = [{ id: 't1', title: 'qaap-task', cwd: '/w', state: 'completed_with_warnings', createdAt: 2 }] as MobileProjectTaskView[];
        list.render(chat);
        head()!.click();
        expect(rows()).to.deep.equal(['qaap-task|Subagent · Checks failing', 'thread|web · Checks failing']);
    });

    it('shows the latest twenty', () => {
        for (let index = 0; index < 23; index++) {
            add(`t${index}`, 'completed', { openedFromId: 'chat' });
        }
        list.render(chat);
        head()!.click();
        expect(rows()).to.have.length(20);
        expect(rows()[0]).to.contain('t22');
        expect(document.querySelector('.qaap-chat-work-more')?.textContent).to.equal('and 3 earlier ones');
    });
});
