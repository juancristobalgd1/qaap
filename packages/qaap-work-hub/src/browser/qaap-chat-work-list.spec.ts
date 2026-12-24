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
import { QaapChatWorkList } from './qaap-chat-work-list';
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

    const add = (id: string, state: string, extra: Partial<QaapAgentConversationSummaryDTO>): void => {
        summaries.push({ id, title: id, cwd: `/w/${id}`, status: state === 'running' ? 'streaming' : 'idle', updatedAt: summaries.length, state, ...extra } as never);
    };
    const rows = (): string[] => [...host.querySelectorAll('.qaap-transcript-thread-report-row')]
        .map(row => [...row.children].map(child => child.textContent).filter(Boolean).join('|'));
    const head = (): HTMLElement | undefined => host.querySelector<HTMLElement>('.qaap-chat-work-head') ?? undefined;
    const headText = (): string => [...head()!.children].map(child => child.textContent).filter(Boolean).join(' · ');

    beforeEach(() => {
        summaries = [];
        approvals = [];
        tasks = [];
        openedTasks = [];
        host = document.createElement('div');
        host.innerHTML = '<div class="theia-mobile-agent-transcript"></div>';
        list = new QaapChatWorkList({
            summaries: () => summaries,
            approvals: () => approvals,
            taskState: summary => (summary as unknown as { state: string }).state,
            projectName: summary => summary.id === 'far' ? 'api' : 'web',
            childTasks: id => id === 'turn' ? tasks : [],
            openTask: id => openedTasks.push(id),
        });
    });

    it('is not there while the chat has started nothing', () => {
        add('other', 'running', { openedFromId: 'x' });
        add('old', 'completed', { openedFromId: 'chat', archived: true });
        add('step', 'running', { parentConversationId: 'chat', taskPlanSubtaskId: 's' });
        list.render(host, chat);
        expect(head()).to.equal(undefined);
    });

    it('does not call finished what ended by asking the user', () => {
        add('asks', 'needs-input', { openedFromId: 'chat' });
        list.render(host, chat);
        expect(headText()).to.equal('1 thread · 1 waiting for you');
    });

    it('says in one line what there is and how it goes, over the messages', () => {
        add('done', 'completed', { openedFromId: 'chat' });
        add('far', 'running', { openedFromId: 'chat' });
        add('helper', 'running', { parentConversationId: 'chat' });
        approvals = [{ conversationId: 'far' } as QaapAgentApprovalRequestDTO];
        list.render(host, chat);
        expect(host.firstElementChild?.className).to.equal('qaap-chat-work');
        expect(headText()).to.equal('2 threads, 1 subagent · 1 waiting for you · 1 working');
        expect(rows()).to.deep.equal([]);
        head()!.click();
        expect(rows()).to.deep.equal(['far|api · Needs you', 'helper|Subagent · Working', 'done|web · Finished']);
        expect(head()!.getAttribute('aria-expanded')).to.equal('true');
    });

    it('leaves its nodes alone while nothing changes, and goes when there is nothing left', () => {
        add('thread', 'running', { openedFromId: 'chat' });
        list.render(host, chat);
        const before = head();
        list.render(host, chat);
        expect(head()).to.equal(before);
        summaries = [];
        list.render(host, chat);
        expect(head()).to.equal(undefined);
    });

    it('follows a change of order alone, and one that still finishes counts as working', () => {
        add('a', 'completed', { openedFromId: 'chat', updatedAt: 1 });
        add('b', 'completed', { openedFromId: 'chat', updatedAt: 2 });
        list.render(host, chat);
        head()!.click();
        expect(rows()).to.deep.equal(['b|web · Finished', 'a|web · Finished']);
        summaries[0] = { ...summaries[0], updatedAt: 3 };
        list.render(host, chat);
        expect(rows()).to.deep.equal(['a|web · Finished', 'b|web · Finished']);
        summaries[1] = { ...summaries[1], status: 'settled' };
        list.render(host, chat);
        expect(rows()).to.deep.equal(['b|web · Working', 'a|web · Finished']);
    });

    it('lists the tasks that have no conversation, and never a subagent twice', () => {
        add('helper', 'completed', { parentConversationId: 'chat', worktreeBranch: 'b' });
        tasks = [
            { id: 't1', title: 'behind the subagent', cwd: '/w/helper', state: 'completed', createdAt: 1 },
            { id: 't2', title: 'qaap-task', cwd: '/w', state: 'failed', createdAt: 2 },
        ] as MobileProjectTaskView[];
        list.render(host, chat);
        expect(headText()).to.equal('2 subagents');
        head()!.click();
        expect(rows()).to.deep.equal(['qaap-task|Subagent · Failed', 'helper|Subagent · Finished']);
        host.querySelector<HTMLElement>('.qaap-transcript-thread-report-row')!.click();
        expect(openedTasks).to.deep.equal(['t2']);
    });

    it('does not take another task for the one of a subagent that only reads, in the same folder', () => {
        add('reader', 'completed', { parentConversationId: 'chat', cwd: '/w' });
        tasks = [
            { id: 't1', title: 'reader', cwd: '/w', state: 'completed', createdAt: 1 },
            { id: 't2', title: 'qaap-task', cwd: '/w', state: 'running', createdAt: 2 },
        ] as MobileProjectTaskView[];
        list.render(host, chat);
        head()!.click();
        expect(rows()).to.deep.equal(['qaap-task|Subagent · Working', 'reader|Subagent · Finished']);
    });

    it('says what the work changed and its pull request, and follows them', () => {
        add('thread', 'completed', { openedFromId: 'chat', linesAdded: 12, linesRemoved: 0 });
        add('landed', 'completed', { openedFromId: 'chat', updatedAt: -1, linkedPullRequest: { owner: 'a', repo: 'b', number: 7, state: 'merged' } });
        list.render(host, chat);
        head()!.click();
        expect(rows()).to.deep.equal(['thread|web · Finished|+12|−0', 'landed|web · Finished|#7 merged']);
        summaries[0] = { ...summaries[0], taskPullRequest: { owner: 'a', repo: 'b', number: 9 } as never };
        list.render(host, chat);
        expect(rows()[0]).to.equal('thread|web · Finished|+12|−0|#9');
    });

    it('says when the work ended with its checks red', () => {
        add('thread', 'completed_with_warnings', { openedFromId: 'chat' });
        tasks = [{ id: 't1', title: 'qaap-task', cwd: '/w', state: 'completed_with_warnings', createdAt: 2 }] as MobileProjectTaskView[];
        list.render(host, chat);
        head()!.click();
        expect(rows()).to.deep.equal(['qaap-task|Subagent · Checks failing', 'thread|web · Checks failing']);
    });

    it('shows the latest twenty', () => {
        for (let index = 0; index < 23; index++) {
            add(`t${index}`, 'completed', { openedFromId: 'chat' });
        }
        list.render(host, chat);
        head()!.click();
        expect(rows()).to.have.length(20);
        expect(rows()[0]).to.contain('t22');
        expect(host.querySelector('.qaap-chat-work-more')?.textContent).to.equal('and 3 earlier ones');
    });
});
