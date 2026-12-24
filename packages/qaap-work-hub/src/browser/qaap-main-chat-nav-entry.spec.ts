// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();
import '@theia/qaap-adapters/lib/browser/qaap-mini-browser-content';
import { expect } from 'chai';
import type { QaapAgentConversationDTO, QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { resolveTranscriptComposerQuickActionsMode } from '@theia/qaap-shared-core/lib/common/qaap-transcript-turn-status';
import { findMainChatSummary, mergeConversationCwdProjects } from './mobile-projects-sessions-sidebar-conversation-projects';
import { QaapMainChatNavEntry } from './qaap-main-chat-nav-entry';
import { resolveWorkHubDeepLinkProject } from './qaap-work-hub-deep-link-project';
disableJSDOM();

describe('Main chat in the sidebar', () => {

    let disable: () => void;
    before(() => { disable = enableJSDOM(); });
    after(() => disable());

    const chat = { id: 'main', cwd: '/r/users/ana/.qaaq/main-chat', origin: 'main-chat', title: 'Main chat', status: 'idle', createdAt: 5 } as QaapAgentConversationSummaryDTO;
    const task = { id: 'task', cwd: '/r/users/ana/acme/web', status: 'idle', createdAt: 1 } as QaapAgentConversationSummaryDTO;

    it('is never a project of the list, and still opens from a link or a notification', () => {
        const projects = mergeConversationCwdProjects([], [chat, task]);
        expect(projects.map((project: MobileProjectEntry) => project.name)).to.deep.equal(['web']);
        expect(resolveWorkHubDeepLinkProject(projects, chat)?.name).to.equal('Main chat');
    });

    it('has none of the suggestions that act on a project', () => {
        const empty = { ...task, messages: [] } as unknown as QaapAgentConversationDTO;
        expect(resolveTranscriptComposerQuickActionsMode(empty, undefined, false)).to.equal('full');
        expect(resolveTranscriptComposerQuickActionsMode({ ...empty, origin: 'main-chat' }, undefined, false)).to.equal('hidden');
    });

    it('is the oldest one that is not archived', () => {
        expect(findMainChatSummary([task, { ...chat, id: 'later', createdAt: 9 }, chat, { ...chat, id: 'old', createdAt: 0, archived: true }])?.id).to.equal('main');
        expect(findMainChatSummary([task])).to.equal(undefined);
    });

    it('shows that it works or has news, and nothing while it is on screen', async () => {
        let summary: QaapAgentConversationSummaryDTO | undefined;
        let open = false;
        let opened = 0;
        const button = document.createElement('button');
        const entry = new QaapMainChatNavEntry(button, {
            summary: () => summary, isOpen: () => open, isUnread: () => true, open: async () => { opened++; },
        }, () => undefined);
        const mark = button.querySelector<HTMLElement>('.qaap-main-chat-mark')!;
        expect(mark.hidden).to.equal(true);
        summary = { ...chat, status: 'streaming' };
        entry.sync();
        expect([mark.hidden, mark.dataset.state, button.getAttribute('aria-label')]).to.deep.equal([false, 'working', 'Main chat, Working']);
        summary = chat;
        entry.sync();
        expect(mark.dataset.state).to.equal('unread');
        open = true;
        entry.sync();
        expect([mark.hidden, button.getAttribute('aria-current')]).to.deep.equal([true, 'page']);
        button.click();
        button.click();
        expect(opened).to.equal(1);
    });

    it('is there only while the server offers it, and remembers that for the next load', async () => {
        const savedFetch = globalThis.fetch;
        const host = { summary: () => undefined, isOpen: () => false, isUnread: () => false, open: async () => undefined };
        const make = (): QaapMainChatNavEntry => new QaapMainChatNavEntry(document.createElement('button'), host, () => undefined);
        try {
            const entry = make();
            expect(entry.button.hidden).to.equal(true);
            globalThis.fetch = (async () => ({ ok: true, json: async () => ({ available: true }) })) as unknown as typeof fetch;
            await entry.refreshAvailability();
            expect(entry.button.hidden).to.equal(false);
            expect(make().button.hidden).to.equal(false);
            globalThis.fetch = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
            await entry.refreshAvailability();
            expect(entry.button.hidden).to.equal(false);
            globalThis.fetch = (async () => ({ ok: true, json: async () => ({ available: false }) })) as unknown as typeof fetch;
            await entry.refreshAvailability();
            expect(entry.button.hidden).to.equal(true);
        } finally {
            globalThis.fetch = savedFetch;
        }
    });
});
