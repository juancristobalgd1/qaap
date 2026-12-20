// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { Command, CommandRegistry } from '@theia/core/lib/common/command';
import { nls } from '@theia/core/lib/common/nls';
import { QAAP_WORK_HUB_UNIFIED_PALETTE_COMMAND_IDS } from '../common/qaap-work-hub-command-palette';
import { createLucideCommandIcon, createLucideMessageCircleIcon } from '@theia/qaap-adapters/lib/browser/qaap-lucide-icons';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';

export interface MobileWorkHubUnifiedSearchChat {
    readonly project: MobileProjectEntry;
    readonly summary: QaapAgentConversationSummaryDTO;
}

export type MobileWorkHubUnifiedSearchTab = 'chats' | 'commands';

/** Search chats and executable commands in one Work Hub dialog. */
export class MobileWorkHubUnifiedSearchDialog {

    protected static activeDialog: MobileWorkHubUnifiedSearchDialog | undefined;

    /** Dismisses any currently open unified search dialog. Returns true if one was open. */
    static dismissActive(): boolean {
        if (!MobileWorkHubUnifiedSearchDialog.activeDialog) {
            return false;
        }
        const active = MobileWorkHubUnifiedSearchDialog.activeDialog;
        active.close(false);
        return true;
    }

    readonly node: HTMLElement;
    protected readonly searchInput: HTMLInputElement;
    protected readonly chatsTab: HTMLButtonElement;
    protected readonly commandsTab: HTMLButtonElement;
    protected readonly results: HTMLElement;
    protected readonly emptyState: HTMLElement;
    protected activeTab: MobileWorkHubUnifiedSearchTab = 'chats';
    protected resultButtons: HTMLButtonElement[] = [];
    protected readonly onKeyDown = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            this.close();
        }
    };

    constructor(
        protected readonly commandRegistry: CommandRegistry,
        protected readonly chats: readonly MobileWorkHubUnifiedSearchChat[],
        protected readonly onOpenChat: (chat: MobileWorkHubUnifiedSearchChat) => void,
        protected readonly onRunCommand: (command: Command) => void,
        protected readonly returnFocus: HTMLElement,
        /** Tab shown when the dialog opens (default: chats). */
        initialTab: MobileWorkHubUnifiedSearchTab = 'chats',
        /** A command's keybinding, shown at the right of its row (undefined: none). */
        protected readonly keybindingLabel: (commandId: string) => string | undefined = () => undefined,
    ) {
        this.activeTab = initialTab;
        this.node = document.createElement('div');
        this.node.className = 'theia-mobile-work-hub-unified-search';
        this.node.setAttribute('role', 'dialog');
        this.node.setAttribute('aria-modal', 'true');
        this.node.setAttribute('aria-label', nls.localize(
            'qaap/sessionsSidebar/unifiedSearch',
            'Search chats and commands',
        ));
        this.node.addEventListener('click', event => {
            if (event.target === this.node) {
                this.close();
            }
        });

        const panel = document.createElement('section');
        panel.className = 'theia-mobile-work-hub-unified-search-panel';

        const closeButton = document.createElement('button');
        closeButton.type = 'button';
        closeButton.className = 'theia-mobile-work-hub-unified-search-close codicon codicon-close';
        closeButton.title = nls.localize('qaap/sessionsSidebar/closeSearch', 'Close search');
        closeButton.setAttribute('aria-label', closeButton.title);
        closeButton.addEventListener('click', () => this.close());

        const searchBox = document.createElement('label');
        searchBox.className = 'theia-mobile-work-hub-unified-search-box';
        const searchIcon = document.createElement('span');
        searchIcon.className = 'codicon codicon-search';
        searchIcon.setAttribute('aria-hidden', 'true');
        this.searchInput = document.createElement('input');
        this.searchInput.type = 'search';
        // Opts out of the theme's boxed input look: the field is the panel's header, on the panel's own background.
        this.searchInput.className = 'theia-mobile-work-hub-unified-search-input';
        this.searchInput.autocomplete = 'off';
        this.searchInput.placeholder = nls.localize('qaap/sessionsSidebar/searchChats', 'Search chats');
        this.searchInput.setAttribute('aria-label', this.searchInput.placeholder);
        this.searchInput.addEventListener('input', () => this.renderResults());
        this.searchInput.addEventListener('keydown', event => {
            if (event.key === 'Enter' && this.resultButtons.length > 0) {
                event.preventDefault();
                this.resultButtons[0].click();
            } else if (event.key === 'ArrowDown' && this.resultButtons.length > 0) {
                event.preventDefault();
                this.resultButtons[0].focus();
            }
        });
        searchBox.append(searchIcon, this.searchInput, closeButton);

        const tabs = document.createElement('div');
        tabs.className = 'theia-mobile-work-hub-unified-search-tabs';
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', nls.localize(
            'qaap/sessionsSidebar/searchType',
            'Search type',
        ));
        this.chatsTab = this.createTab('chats', nls.localize(
            'qaap/sessionsSidebar/chatsTab',
            'Chats',
        ));
        this.commandsTab = this.createTab('commands', nls.localize(
            'qaap/sessionsSidebar/commandsTab',
            'Commands',
        ));
        tabs.append(this.chatsTab, this.commandsTab);
        this.syncActiveTabChrome();

        this.results = document.createElement('div');
        this.results.className = 'theia-mobile-work-hub-unified-search-results';
        this.results.setAttribute('role', 'listbox');
        this.results.setAttribute('aria-label', nls.localize(
            'qaap/sessionsSidebar/searchResults',
            'Search results',
        ));
        this.results.setAttribute('aria-live', 'polite');
        this.results.addEventListener('keydown', event => this.onResultsKeyDown(event));
        this.results.addEventListener('scroll', () => this.syncResultsFade(), { passive: true });

        this.emptyState = document.createElement('p');
        this.emptyState.className = 'theia-mobile-work-hub-unified-search-empty';
        panel.append(searchBox, tabs, this.results, this.emptyState);
        this.node.append(panel);
    }

    show(): void {
        if (MobileWorkHubUnifiedSearchDialog.activeDialog && MobileWorkHubUnifiedSearchDialog.activeDialog !== this) {
            MobileWorkHubUnifiedSearchDialog.activeDialog.close(false);
        }
        MobileWorkHubUnifiedSearchDialog.activeDialog = this;
        document.body.append(this.node);
        document.addEventListener('keydown', this.onKeyDown, true);
        this.renderResults();
        this.searchInput.focus();
    }

    dispose(): void {
        this.close(false);
        this.node.remove();
    }

    protected close(restoreFocus = true): void {
        if (MobileWorkHubUnifiedSearchDialog.activeDialog === this) {
            MobileWorkHubUnifiedSearchDialog.activeDialog = undefined;
        }
        document.removeEventListener('keydown', this.onKeyDown, true);
        this.node.remove();
        if (restoreFocus && this.returnFocus?.isConnected) {
            this.returnFocus.focus({ preventScroll: true });
        }
    }

    /** Arrow keys walk the results; Up from the first one returns to the search field. */
    protected onResultsKeyDown(event: KeyboardEvent): void {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
            return;
        }
        const index = this.resultButtons.indexOf(document.activeElement as HTMLButtonElement);
        if (index < 0) {
            return;
        }
        event.preventDefault();
        const next = this.resultButtons[index + (event.key === 'ArrowDown' ? 1 : -1)];
        if (next) {
            next.focus();
        } else if (event.key === 'ArrowUp') {
            this.searchInput.focus();
        }
    }

    /** Keeps tab selection state and the input placeholder in step with {@link activeTab}. */
    protected syncActiveTabChrome(): void {
        this.chatsTab.setAttribute('aria-selected', String(this.activeTab === 'chats'));
        this.commandsTab.setAttribute('aria-selected', String(this.activeTab === 'commands'));
        this.searchInput.placeholder = this.activeTab === 'chats'
            ? nls.localize('qaap/sessionsSidebar/searchChats', 'Search chats')
            : nls.localize('qaap/sessionsSidebar/searchCommands', 'Search commands');
        this.searchInput.setAttribute('aria-label', this.searchInput.placeholder);
    }

    protected createTab(tab: MobileWorkHubUnifiedSearchTab, label: string): HTMLButtonElement {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-mobile-work-hub-unified-search-tab';
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-selected', String(this.activeTab === tab));
        const icon = tab === 'chats' ? createLucideMessageCircleIcon() : createLucideCommandIcon();
        icon.classList.add('theia-mobile-work-hub-unified-search-tab-icon');
        const text = document.createElement('span');
        text.textContent = label;
        button.append(icon, text);
        button.addEventListener('click', () => {
            this.activeTab = tab;
            this.syncActiveTabChrome();
            this.renderResults();
            this.searchInput.focus({ preventScroll: true });
        });
        return button;
    }

    protected renderResults(): void {
        this.results.replaceChildren();
        this.resultButtons = [];
        const query = this.searchInput.value.trim().toLocaleLowerCase();
        if (this.activeTab === 'chats') {
            for (const chat of this.filteredChats(query).slice(0, 30)) {
                const rawTitle = typeof chat.summary?.title === 'string' ? chat.summary.title.trim() : '';
                const label = rawTitle || nls.localize(
                    'qaap/mobileProjects/untitledChat',
                    'Untitled chat',
                );
                const branch = typeof chat.summary?.worktreeBranch === 'string' ? chat.summary.worktreeBranch.trim() : '';
                const projectName = chat.project?.name ?? '';
                const agentId = chat.summary?.agentId ?? '';
                const detail = branch
                    ? `${projectName} · ${branch} · ${agentId}`
                    : `${projectName} · ${agentId}`;
                this.appendResult(label, detail, () => {
                    this.close(false);
                    this.onOpenChat(chat);
                });
            }
        } else {
            for (const command of this.filteredCommands(query)) {
                const keybinding = this.keybindingLabel(command.id) ?? '';
                this.appendResult(command.label!.trim(), keybinding, () => {
                    this.close(false);
                    this.onRunCommand(command);
                }, keybinding ? 'theia-mod-keybinding' : undefined);
            }
        }
        const hasResults = this.resultButtons.length > 0;
        this.results.hidden = !hasResults;
        this.results.scrollTop = 0;
        this.syncResultsFade();
        this.emptyState.hidden = hasResults;
        if (!hasResults) {
            this.emptyState.textContent = this.activeTab === 'chats'
                ? nls.localize('qaap/sessionsSidebar/noChatsFound', 'No matching chats')
                : nls.localize('qaap/sessionsSidebar/noCommandsFound', 'No matching commands');
        }
    }

    /** Fades the edge of the list that still has results beyond it. */
    protected syncResultsFade(): void {
        const { scrollTop, scrollHeight, clientHeight } = this.results;
        this.results.classList.toggle('theia-mod-more-above', scrollTop > 2);
        this.results.classList.toggle('theia-mod-more-below', scrollTop + clientHeight < scrollHeight - 2);
    }

    protected filteredChats(query: string): MobileWorkHubUnifiedSearchChat[] {
        if (!query) {
            return [...this.chats].sort((a, b) => (b.summary?.updatedAt ?? 0) - (a.summary?.updatedAt ?? 0));
        }
        return this.chats.filter(({ project, summary }) => [
            summary?.title,
            summary?.agentId,
            summary?.lastMessagePreview,
            summary?.worktreeBranch,
            summary?.taskPullRequest?.branch,
            summary?.linkedPullRequest ? `#${summary.linkedPullRequest.number}` : undefined,
            summary?.linkedPullRequest?.title,
            summary?.taskPullRequest ? `#${summary.taskPullRequest.number}` : undefined,
            summary?.pullRequestWatch ? `#${summary.pullRequestWatch.number}` : undefined,
            project?.name,
            project?.github?.fullName,
        ].some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(query)));
    }

    /** Only the Work Hub's own commands, in the Work Hub order, each when visible; IDE commands stay in the IDE palette. */
    protected filteredCommands(query: string): Command[] {
        const ordered = QAAP_WORK_HUB_UNIFIED_PALETTE_COMMAND_IDS
            .map(id => this.commandRegistry.getCommand(id))
            .filter((command): command is Command => !!command?.label?.trim() && this.commandRegistry.isVisible(command.id));
        if (!query) {
            return ordered;
        }
        return ordered.filter(command => [command.label, command.category, command.id]
            .some(value => value?.toLocaleLowerCase().includes(query)));
    }

    protected appendResult(label: string, detail: string, onClick: () => void, detailClass?: string): void {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'theia-mobile-work-hub-unified-search-result';
        button.setAttribute('role', 'option');
        const title = document.createElement('span');
        title.className = 'theia-mobile-work-hub-unified-search-result-title';
        title.textContent = label;
        button.append(title);
        if (detail) {
            const description = document.createElement('span');
            description.className = 'theia-mobile-work-hub-unified-search-result-detail';
            if (detailClass) {
                description.classList.add(detailClass);
            }
            description.textContent = detail;
            button.append(description);
        }
        button.addEventListener('click', onClick);
        this.resultButtons.push(button);
        this.results.append(button);
    }
}
