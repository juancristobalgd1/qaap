// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { MobileProjectsCardMenuHost } from './mobile-projects-card-menu-ui';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { MobileProjectsCardMenuUi } = require('./mobile-projects-card-menu-ui') as typeof import('./mobile-projects-card-menu-ui');

disableImportJSDOM();

const project = (overrides: Partial<MobileProjectEntry> = {}): MobileProjectEntry => ({
    id: 'proj-1',
    name: 'proj-1',
    color: '#000',
    branch: 'main',
    status: 'idle',
    task: '',
    progress: 0,
    agents: [],
    lastActive: '—',
    tokens: '—',
    cost: '—',
    pinned: false,
    isCurrent: false,
    ...overrides,
});

describe('MobileProjectsCardMenuUi.buildProjectOptionsMenu', () => {

    useSuiteJSDOM();

    it('lists Pin first (New agent is now a standalone row button)', () => {
        const target = project({ id: 'alpha' });
        const originalMatchMedia = window.matchMedia;
        window.matchMedia = (query: string): MediaQueryList => ({
            matches: query === '(max-width: 767px), (pointer: coarse)',
            media: query,
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        } as MediaQueryList);
        const host = {
            projectsService: { canRemove: () => true, getProjectCwd: () => undefined },
            conversationIndexUi: {
                conversationsForProject: () => [],
                countFailedTasks: () => 0,
            },
            onTogglePin: async () => undefined,
            onRemoveProject: async () => undefined,
            onClearProjectChats: async () => undefined,
            onClearFailedTasks: async () => undefined,
            closeCurrentWorkspace: async () => undefined,
        } as unknown as MobileProjectsCardMenuHost;

        const ui = new MobileProjectsCardMenuUi(host);
        try {
            const menu = ui.buildProjectOptionsMenu(target);
            const items = [...menu.querySelectorAll('.theia-mobile-projects-card-menu-item')];
            expect(items.map(item => item.textContent?.trim())).to.deep.equal([
                'Open project',
                'Pin',
                'Remove',
                'Clear all tasks',
            ]);
            // Why an option is off, for a screen without tooltips; nothing under the ones that need no words.
            expect([...menu.querySelectorAll<HTMLElement>('[data-hint]')].map(label => `${label.textContent}: ${label.dataset.hint}`)).to.deep.equal(['Clear all tasks: No tasks to clear']);
            expect(items[0]?.querySelector('.codicon-add')).to.equal(null);

            window.matchMedia = (query: string): MediaQueryList => ({
                matches: false,
                media: query,
                onchange: null,
                addListener: () => undefined,
                removeListener: () => undefined,
                addEventListener: () => undefined,
                removeEventListener: () => undefined,
                dispatchEvent: () => false,
            } as MediaQueryList);
            const desktopMenu = ui.buildProjectOptionsMenu(target);
            expect([...desktopMenu.querySelectorAll('.theia-mobile-projects-card-menu-item')]
                .map(item => item.textContent?.trim())).to.include('Open in IDE');
        } finally {
            window.matchMedia = originalMatchMedia;
        }
    });
});

describe('MobileProjectsCardMenuUi project Open project item', () => {

    useSuiteJSDOM();

    it('opens the project from the menu and hides the sessions overlay', async () => {
        const target = project({ id: 'alpha' });
        const selected: string[] = [];
        let hidOverlay = false;
        const host = {
            projectsService: { canRemove: () => true, getProjectCwd: () => undefined },
            conversationIndexUi: {
                conversationsForProject: () => [],
                countFailedTasks: () => 0,
            },
            sessionsSidebar: { hideForMobileOverlay: () => { hidOverlay = true; } },
            selectSessionsSidebarProject: async (entry: MobileProjectEntry) => { selected.push(entry.id); },
            onTogglePin: async () => undefined,
            onRemoveProject: async () => undefined,
            onClearProjectChats: async () => undefined,
            onClearFailedTasks: async () => undefined,
            closeCurrentWorkspace: async () => undefined,
        } as unknown as MobileProjectsCardMenuHost;

        const ui = new MobileProjectsCardMenuUi(host);
        const menu = ui.buildProjectOptionsMenu(target);
        const openItem = [...menu.querySelectorAll<HTMLElement>('.theia-mobile-projects-card-menu-item')]
            .find(item => item.textContent?.trim() === 'Open project');
        expect(openItem).to.not.equal(undefined);
        openItem!.click();
        await new Promise<void>(resolve => { setTimeout(resolve, 0); });

        expect(selected).to.deep.equal(['alpha']);
        expect(hidOverlay).to.equal(true);
    });
});

describe('MobileProjectsCardMenuUi.buildConversationMenu', () => {

    useSuiteJSDOM();

    it('offers to use or discard the changes of a copy of a task, not while it works, and of nothing else', () => {
        const chosen: string[] = [];
        const ui = new MobileProjectsCardMenuUi({
            conversationIndexUi: {
                resolveConversationFlags: () => ({ priority: false, paused: false }), findSummaryById: () => undefined,
                conversationsForProject: () => [{ id: 'original', cwd: '/shared' }],
            },
            ensureOverlayUi: () => ({ parallel: { openVariantChooseSheet: (summary: { id: string }) => chosen.push(summary.id) } }),
        } as unknown as MobileProjectsCardMenuHost);
        const item = (extra: object): HTMLButtonElement | undefined => {
            const menu = ui.buildConversationMenu(project({ id: 'alpha' }), {
                id: 'c1', title: 'T', cwd: '/w', agentId: 'codex', status: 'idle', createdAt: 1, updatedAt: 2, messageCount: 2, worktreeBranch: 'b', ...extra,
            } as never);
            return [...menu.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('Use or discard its changes'));
        };
        item({ forkedFromId: 'chat' })!.click();
        expect(chosen).to.deep.equal(['c1']);
        expect(item({ forkedFromId: 'chat', status: 'streaming' })?.disabled).to.equal(true);
        expect(item({ forkedFromId: 'chat', cwd: '/shared' })).to.equal(undefined);
        expect(item({ openedFromId: 'chat' })).to.equal(undefined);
        expect(item({ parentConversationId: 'chat' })).to.equal(undefined);
        expect(item({ forkedFromId: 'chat', worktreeBranch: undefined })).to.equal(undefined);
        expect(item({})).to.equal(undefined);
    });

    it('offers Retry for self-reported stop failures even when status is idle', () => {
        const target = project({ id: 'alpha' });
        let retried = false;
        const host = {
            chatService: undefined,
            conversations: undefined,
            conversationIndexUi: {
                resolveConversationFlags: () => ({ priority: false, paused: false }),
                findSummaryById: () => undefined,
            },
            conversationFlags: undefined,
            ensureOverlayUi: () => ({ parallel: { openVariantChooseSheet: () => undefined } }),
            onRetryConversation: async () => { retried = true; },
            onForkConversation: async () => undefined,
            onRenameConversation: async () => undefined,
            onSetConversationPriority: async () => undefined,
            onSetConversationPaused: async () => undefined,
            onCancelConversation: async () => undefined,
            onArchiveConversation: async () => undefined,
            onDeleteConversation: async () => undefined,
            openConversationSummary: async () => undefined,
        } as unknown as MobileProjectsCardMenuHost;

        const ui = new MobileProjectsCardMenuUi(host);
        const menu = ui.buildConversationMenu(target, {
            id: 'c1',
            title: 'Find and fix a bug',
            status: 'idle',
            createdAt: 1,
            updatedAt: 2,
            messageCount: 2,
            agentId: 'qaiq',
            cwd: '/repo',
            source: 'vps',
            lastMessageRole: 'agent',
            lastMessagePreview: 'Stopped: tool failed',
        } as never);
        const retry = [...menu.querySelectorAll('.theia-mobile-projects-card-menu-item')]
            .find(item => item.textContent?.includes('Retry'));
        expect(retry).to.not.equal(undefined);
        (retry as HTMLElement).click();
        expect(retried).to.equal(true);
    });

    it('offers Continue task next to Retry for an interrupted turn, and only Retry for a plain failure', () => {
        const target = project({ id: 'alpha' });
        let continued = 0;
        const host = {
            chatService: undefined,
            conversations: undefined,
            conversationIndexUi: {
                resolveConversationFlags: () => ({ priority: false, paused: false }),
                findSummaryById: () => undefined,
            },
            conversationFlags: undefined,
            ensureOverlayUi: () => ({ parallel: { openVariantChooseSheet: () => undefined } }),
            onRetryConversation: async () => undefined,
            onContinueConversation: async () => { continued++; },
        } as unknown as MobileProjectsCardMenuHost;
        const ui = new MobileProjectsCardMenuUi(host);
        const failed = (lastMessageError: string): never => ({
            id: 'c1',
            title: 'Task',
            status: 'failed',
            createdAt: 1,
            updatedAt: 2,
            messageCount: 2,
            agentId: 'qaiq',
            cwd: '/repo',
            source: 'vps',
            lastMessageRole: 'agent',
            lastMessageError,
        } as never);
        const labels = (menu: HTMLElement): string[] => [...menu.querySelectorAll('.theia-mobile-projects-card-menu-item')]
            .map(item => item.textContent ?? '');

        const interrupted = ui.buildConversationMenu(target, failed('Stopped automatically after 46 min: the turn exceeded the maximum allowed time.'));
        expect(labels(interrupted).some(label => label.includes('Continue task'))).to.equal(true);
        expect(labels(interrupted).some(label => label.includes('Retry task'))).to.equal(true);
        const item = [...interrupted.querySelectorAll('.theia-mobile-projects-card-menu-item')]
            .find(candidate => candidate.textContent?.includes('Continue task')) as HTMLElement;
        item.click();
        expect(continued).to.equal(1);

        const plain = ui.buildConversationMenu(target, failed('Bash exited with code 1.'));
        expect(labels(plain).some(label => label.includes('Continue task'))).to.equal(false);
        expect(labels(plain).some(label => label.includes('Retry task'))).to.equal(true);
    });

    it('re-reads the summary on Continue / Retry and skips a run that is already recovering', () => {
        const target = project({ id: 'alpha' });
        const failed = {
            id: 'c1', title: 'Task', status: 'failed', createdAt: 1, updatedAt: 2, messageCount: 2, agentId: 'qaiq',
            cwd: '/repo', source: 'vps', lastMessageRole: 'agent',
            lastMessageError: 'Stopped automatically after 46 min: the turn exceeded the maximum allowed time.',
        };
        let latest: object = failed;
        const calls: string[] = [];
        const host = {
            chatService: undefined,
            conversations: undefined,
            conversationIndexUi: {
                resolveConversationFlags: () => ({ priority: false, paused: false }),
                findSummaryById: () => latest,
            },
            conversationFlags: undefined,
            ensureOverlayUi: () => ({ parallel: { openVariantChooseSheet: () => undefined } }),
            onRetryConversation: async () => { calls.push('retry'); },
            onContinueConversation: async () => { calls.push('continue'); },
        } as unknown as MobileProjectsCardMenuHost;
        const menu = new MobileProjectsCardMenuUi(host).buildConversationMenu(target, failed as never);
        const item = (label: string): HTMLElement => [...menu.querySelectorAll('.theia-mobile-projects-card-menu-item')]
            .find(candidate => candidate.textContent?.includes(label)) as HTMLElement;

        // A first recovery flipped the summary to streaming while the menu stayed open.
        latest = { ...failed, status: 'streaming' };
        item('Continue task').click();
        item('Retry task').click();
        expect(calls).to.deep.equal([]);

        latest = failed;
        item('Retry task').click();
        expect(calls).to.deep.equal(['retry']);
    });

    it('uses pin icons for the high-priority (pin) action', () => {
        const target = project({ id: 'alpha' });
        const host = {
            chatService: undefined,
            conversations: undefined,
            conversationIndexUi: {
                resolveConversationFlags: () => ({ priority: false, paused: false }),
            },
            conversationFlags: { /* present so flag actions stay enabled */ },
            ensureOverlayUi: () => ({ parallel: { openVariantChooseSheet: () => undefined } }),
            onRetryConversation: async () => undefined,
            onForkConversation: async () => undefined,
            onRenameConversation: async () => undefined,
            onSetConversationPriority: async () => undefined,
            onSetConversationPaused: async () => undefined,
            onCancelConversation: async () => undefined,
            onArchiveConversation: async () => undefined,
            onDeleteConversation: async () => undefined,
            openConversationSummary: async () => undefined,
        } as unknown as MobileProjectsCardMenuHost;

        const ui = new MobileProjectsCardMenuUi(host);
        const menu = ui.buildConversationMenu(target, {
            id: 'c1',
            title: 'Find and fix a bug',
            status: 'idle',
            createdAt: 1,
            updatedAt: 2,
            messageCount: 2,
            agentId: 'qaiq',
            cwd: '/repo',
            source: 'vps',
            lastMessageRole: 'agent',
            lastMessagePreview: 'Hello',
        } as never);
        const priority = [...menu.querySelectorAll('.theia-mobile-projects-card-menu-item')]
            .find(item => item.textContent?.trim() === 'Pin');
        expect(priority).to.not.equal(undefined);
        expect(priority?.querySelector('.codicon-pin')).to.not.equal(null);
        expect(priority?.querySelector('.codicon-star-empty')).to.equal(null);
        const removedRunVariants = [...menu.querySelectorAll('.theia-mobile-projects-card-menu-item')]
            .find(item => item.textContent?.includes('Run variants'));
        expect(removedRunVariants).to.equal(undefined);
    });
    it('offers "Copy full conversation" for the thread it belongs to', () => {
        const copied: string[] = [];
        const host = {
            chatService: undefined,
            conversations: undefined,
            conversationIndexUi: { resolveConversationFlags: () => ({ priority: false, paused: false }) },
            conversationFlags: {},
            ensureOverlayUi: () => ({ parallel: { openVariantChooseSheet: () => undefined } }),
            onCopyConversation: async (summary: { id: string }) => { copied.push(summary.id); },
        } as unknown as MobileProjectsCardMenuHost;
        const menu = new MobileProjectsCardMenuUi(host).buildConversationMenu(project({ id: 'alpha' }), {
            id: 'c-copy', title: 'Ship it', status: 'idle', createdAt: 1, updatedAt: 2, messageCount: 4,
            agentId: 'codex', cwd: '/repo', source: 'vps',
        } as never);
        const copy = [...menu.querySelectorAll<HTMLButtonElement>('.theia-mobile-projects-card-menu-item')]
            .find(item => item.textContent?.trim() === 'Copy full conversation');
        expect(copy?.querySelector('.codicon-copy')).to.not.equal(null);
        copy!.click();
        expect(copied).to.deep.equal(['c-copy']);
    });
});

describe('MobileProjectsCardMenuUi streamlined conversation menu', () => {

    useSuiteJSDOM();

    it('omits worktree landing, pause, and PR consent/toggle items and offers Settle / Unsettle instead', () => {
        const settledCalls: boolean[] = [];
        const build = (paused: boolean): HTMLElement => {
            const host = {
                chatService: undefined,
                conversations: undefined,
                conversationIndexUi: { resolveConversationFlags: () => ({ priority: false, paused }) },
                conversationFlags: {},
                ensureOverlayUi: () => ({ parallel: { openVariantChooseSheet: () => undefined } }),
                onSetConversationPaused: async (_project: unknown, _summary: unknown, next: boolean) => { settledCalls.push(next); },
                onArchiveConversation: async () => undefined,
                onDeleteConversation: async () => undefined,
            } as unknown as MobileProjectsCardMenuHost;
            return new MobileProjectsCardMenuUi(host).buildConversationMenu(project({ id: 'alpha' }), {
                id: 'c1',
                title: 'T',
                status: 'idle',
                createdAt: 1,
                updatedAt: 2,
                messageCount: 2,
                agentId: 'qaiq',
                cwd: '/repo',
                source: 'vps',
                worktreeBranch: 'qaap/worktree/abc',
                parallelBaseCwd: '/repo',
                taskPullRequest: { owner: 'acme', repo: 'demo', branch: 'qaap/task/c1', state: 'awaiting-consent', updatedAt: 1 },
            } as never);
        };

        const activeMenu = build(false);
        const activeLabels = [...activeMenu.querySelectorAll('.theia-mobile-projects-card-menu-item')].map(item => item.textContent?.trim());
        expect(activeLabels).to.not.include('Merge or close worktree');
        expect(activeLabels).to.not.include('Pause task');
        expect(activeLabels).to.not.include('Allow PRs on acme/demo');
        expect(activeLabels).to.not.include('Not now');
        expect(activeLabels).to.not.include('Create PR when done');
        expect(activeLabels).to.include('Settle');
        expect(activeLabels).to.include('Archive task');
        expect(activeLabels).to.include('Delete task');

        const settleItem = [...activeMenu.querySelectorAll<HTMLButtonElement>('.theia-mobile-projects-card-menu-item')]
            .find(item => item.textContent?.trim() === 'Settle');
        settleItem!.click();

        const settledMenu = build(true);
        const unsettleItem = [...settledMenu.querySelectorAll<HTMLButtonElement>('.theia-mobile-projects-card-menu-item')]
            .find(item => item.textContent?.trim() === 'Unsettle');
        expect(unsettleItem).to.not.equal(undefined);
        unsettleItem!.click();

        expect(settledCalls).to.deep.equal([true, false]);
    });
});

describe('MobileProjectsCardMenuUi.toggleCardMenu', () => {

    useSuiteJSDOM();

    let originalRequestAnimationFrame: typeof window.requestAnimationFrame;

    beforeEach(() => {
        originalRequestAnimationFrame = window.requestAnimationFrame;
    });

    afterEach(() => {
        window.requestAnimationFrame = originalRequestAnimationFrame;
    });

    it('closes when the same anchor is clicked with a new menu instance', () => {
        window.requestAnimationFrame = ((callback: FrameRequestCallback): number => {
            callback(0);
            return 1;
        }) as typeof window.requestAnimationFrame;
        const root = document.createElement('div');
        document.body.appendChild(root);
        const host = {
            root,
            scroll: root,
            sessionsSidebar: undefined,
        } as unknown as MobileProjectsCardMenuHost;
        const ui = new MobileProjectsCardMenuUi(host);
        const card = document.createElement('div');
        const btn = document.createElement('button');
        root.append(card, btn);
        const menu1 = document.createElement('div');
        ui.toggleCardMenu(card, menu1, btn);
        expect(menu1.classList.contains('theia-mod-open')).to.equal(true);
        const menu2 = document.createElement('div');
        ui.toggleCardMenu(card, menu2, btn);
        expect(menu1.classList.contains('theia-mod-open')).to.equal(false);
        expect(menu2.classList.contains('theia-mod-open')).to.equal(false);
    });
});
