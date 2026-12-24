// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import type { URI } from '@theia/core/lib/common/uri';
import { AIVariableResolutionRequest } from '@theia/ai-core';
import {
    buildStickyComposerMentionOptions,
    buildStickyComposerSkillOptions,
    type StickyComposerPullRequestTarget,
    type StickyComposerTokenOption,
} from '../common/qaap-sticky-composer-mention';
import { buildStickyComposerSlashSections, type StickyComposerSlashSection } from '../common/qaap-sticky-composer-slash-menu';
import { isQaapPluginsMarketplaceEnabled } from '../common/qaap-plugins-marketplace-entry';
import { isAgentsHubIdleConversationSummary } from '@theia/qaap-shared-core/lib/common/qaap-agents-hub-landing';
import type { QaapAgentConversationSummaryDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    applyComposerContextEntryPreview,
    composerEntryFileName,
    resolveStickyComposerContextEntry,
    writeComposerInput,
    type StickyComposerContextChipView,
} from './qaap-sticky-composer-context-ui';
import { QaapComposerInlineTokens, type QaapComposerPullRequestState } from '../common/qaap-composer-inline-tokens';
import {
    attachComposerMcp,
    attachComposerPlugin,
    composerAttachmentIdFromRequest,
    composerPluginIds,
    createComposerContextEntry,
    detachComposerMcp,
    detachComposerPlugin,
    finalizeComposerContextEntry,
    hasPendingComposerContextEntries,
    revokeComposerContextPreview,
    type StickyComposerContextEntry,
} from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import { listQaapComposerPickerAgents, type QaapAgentTaskAgentOption, type QaapQaiqModelOption } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import type { MobileComposerAttachHandlers } from './qaap-mobile-composer-device-attach';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import type { MobileProjectsTranscriptStickyComposerUi } from './mobile-projects-transcript-sticky-composer-ui';
import { QaapUserMcpAttachmentStore } from '@theia/qaap-shared-core/lib/browser/qaap-user-mcp-attachment-store';
import { fetchQaapGithubRepositoryPullRequests } from '@theia/qaap-adapters/lib/browser/qaap-github-auth-client';
import { parseQaapWorkspaceRepoRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import {
    buildStickyComposerPullRequestOptions,
    type StickyComposerPullRequestListState,
} from '../common/qaap-sticky-composer-pull-request-options';

/** A project's pull request list is reused this long before the `#` menu asks GitHub again. */
const PULL_REQUEST_LIST_TTL_MS = 60_000;

/** A harness's models are reused this long before the `@` menu asks for them again. */
const MENTION_MODELS_TTL_MS = 5 * 60_000;

/**
 * Surfaces a failed device attachment. Logs the real error (there is no console on mobile) and shows
 * the concrete reason in the snackbar when the upload rejected with one, instead of the opaque generic
 * message that hid the root cause.
 */
function showDeviceAttachFailed(error?: unknown): void {
    const detail = error instanceof Error ? error.message.trim() : typeof error === 'string' ? error.trim() : '';
    if (error !== undefined) {
        console.error('[qaap] device attachment failed', error);
    }
    const message = detail
        ? nls.localize(
            'qaap/mobileProjects/stickyComposerAttachDeviceFailedDetail',
            'Could not attach files from this device: {0}',
            detail,
        )
        : nls.localize(
            'qaap/mobileProjects/stickyComposerAttachDeviceFailed',
            'Could not attach files from this device.',
        );
    MobileSnackbar.show(message, { kind: 'warning', duration: detail ? 5000 : 2800 });
}

export interface MobileProjectsStickyComposerContextHost {
    stickyComposerContext: StickyComposerContextEntry[];
    transcriptComposerContext: StickyComposerContextEntry[];
    stickyComposerDraft: string;
    transcriptComposerDraft: string;
    pickContextVariable?: (anchor: HTMLElement, handlers: MobileComposerAttachHandlers) => Promise<AIVariableResolutionRequest[]>;
    dropComposerFiles?: (files: File[], handlers: MobileComposerAttachHandlers) => void;
    formatContextChip?: (item: AIVariableResolutionRequest) => StickyComposerContextChipView | undefined;
    getComposerVariables?: () => readonly import('@theia/ai-core').AIVariable[];
    getComposerSkills?: () => readonly { readonly name: string; readonly description?: string }[];
    openAiConfigurationSheet?: (tabId?: string) => Promise<void>;
    transcriptOpenSummary?: QaapAgentConversationSummaryDTO;
    transcriptComposerSummary?: QaapAgentConversationSummaryDTO;
    transcriptComposerProject?: MobileProjectEntry;
    stickyComposerHost?: HTMLElement;
    transcriptComposerHost?: HTMLElement;
    stickyComposerSheetsUi?: Pick<import('./mobile-projects-sticky-composer-sheets-ui').MobileProjectsStickyComposerSheetsUi, 'resolveModelsForAgentPickerSafe'>;
    /** Shows exactly that pull request next to the chat (a sheet on phones). */
    openPullRequestInPanel?(pullRequest: StickyComposerPullRequestTarget): boolean;
    transcriptStickyComposerUi: MobileProjectsTranscriptStickyComposerUi;
    stickyComposerRenderUi: import('./mobile-projects-sticky-composer-render-ui').MobileProjectsStickyComposerRenderUi;
    stickyComposerAgentsUi: import('./mobile-projects-sticky-composer-agents-ui').MobileProjectsStickyComposerAgentsUi;
}

export class MobileProjectsStickyComposerContextUi {
    /** `#` menu pull requests per repository (`owner/name`, lower case). */
    protected readonly pullRequestLists = new Map<string, { state: StickyComposerPullRequestListState; loadedAt: number }>();
    protected readonly tokenOptionListeners = new Set<() => void>();
    /** `@` menu models per harness id. */
    protected readonly mentionModels = new Map<string, { readonly models: readonly QaapQaiqModelOption[]; readonly loadedAt: number }>();
    protected mentionModelsLoading = false;

    constructor(protected readonly host: MobileProjectsStickyComposerContextHost) { }

    /** Open `@ # /` menus repaint when options that load later (the `#` pull requests) arrive. */
    onDidChangeTokenOptions(listener: () => void): { dispose(): void } {
        this.tokenOptionListeners.add(listener);
        return { dispose: () => { this.tokenOptionListeners.delete(listener); } };
    }

    /**
     * The `#` menu: the pull requests of the project's GitHub repository, newest first (the first open of the menu loads
     * them; a row says so meanwhile). Replaces the IDE's `#` variables list, which the Work Hub composer does not use.
     */
    resolveComposerPullRequestOptions(project: MobileProjectEntry | undefined): StickyComposerTokenOption[] {
        const fullName = project ? this.projectRepositoryFullName(project) : undefined;
        if (!fullName) {
            return buildStickyComposerPullRequestOptions({ kind: 'no-repository' });
        }
        const [owner, name] = fullName.split('/');
        const key = fullName.toLowerCase();
        const cached = this.pullRequestLists.get(key);
        const stale = !cached || (cached.state.kind !== 'loading' && Date.now() - cached.loadedAt > PULL_REQUEST_LIST_TTL_MS);
        if (stale) {
            this.loadPullRequests(fullName, key, cached?.state.kind === 'ready' ? cached.state : undefined);
        }
        return buildStickyComposerPullRequestOptions(this.pullRequestLists.get(key)?.state ?? { kind: 'loading' }, { owner, name });
    }

    /** State of a pull request named in the draft, for its colour and icon; asks GitHub at most as often as the `#` menu. */
    resolveComposerPullRequestState(project: MobileProjectEntry | undefined, pullRequestNumber: number): QaapComposerPullRequestState | undefined {
        return this.resolveComposerPullRequestOptions(project).find(option => option.pullRequest?.number === pullRequestNumber)?.pullRequestState;
    }

    openComposerPullRequest(pullRequest: StickyComposerPullRequestTarget): void {
        if (this.host.openPullRequestInPanel?.(pullRequest) !== true) {
            window.open(pullRequest.url, '_blank', 'noopener');
        }
    }

    protected fireTokenOptionsChanged(): void {
        for (const listener of [...this.tokenOptionListeners]) {
            listener();
        }
    }

    /** `owner/name` of the project's GitHub repository: its GitHub metadata, else its clone path (local workspaces). */
    protected projectRepositoryFullName(project: MobileProjectEntry): string | undefined {
        const fromGithub = project.github?.fullName?.trim();
        if (fromGithub) {
            return fromGithub;
        }
        // A task worktree belongs to its source clone; a local clone sits at `…/{owner}/{repo}`.
        const path = project.worktreeSourceCwd ?? project.uri?.path.toString();
        const clone = path ? parseQaapWorkspaceRepoRoot(path) : undefined;
        return clone ? `${clone.owner}/${clone.repo}` : undefined;
    }

    protected loadPullRequests(fullName: string, key: string, previous: StickyComposerPullRequestListState | undefined): void {
        // A refresh keeps showing the previous list (and is not started again while it runs) instead of the loading row.
        this.pullRequestLists.set(key, { state: previous ?? { kind: 'loading' }, loadedAt: Date.now() });
        const [owner, name] = fullName.split('/');
        // Scoped to the repository on GitHub's side: an account-wide search page could be filled by other repositories.
        void fetchQaapGithubRepositoryPullRequests(owner ?? '', name ?? '').then(response => {
            if (!response.signedIn) {
                return { kind: 'signed-out' } as const;
            }
            return { kind: 'ready', pullRequests: response.pullRequests.map(pr => ({ number: pr.number, title: pr.title, state: pr.state })) } as const;
        }, (error: unknown) => ({
            kind: 'error',
            message: error instanceof Error && error.message
                ? error.message
                : nls.localize('qaap/composer/pullRequests/failed', 'Pull requests could not be loaded'),
        }) as const).then(state => {
            this.pullRequestLists.set(key, { state, loadedAt: Date.now() });
            this.fireTokenOptionsChanged();
        });
    }

    async onStickyComposerAttach(
        project: MobileProjectEntry,
        anchor: HTMLElement,
    ): Promise<void> {
        if (!this.host.pickContextVariable) {
            return;
        }
        const variables = await this.host.pickContextVariable(
            anchor,
            this.createStickyComposerAttachHandlers(project.uri, QaapUserMcpAttachmentStore.projectScope(project.id)),
        );
        if (variables.length === 0) {
            return;
        }
        for (const request of variables) {
            const entry = createComposerContextEntry(request);
            this.mentionByName('sticky', composerEntryFileName(entry), true);
            this.host.stickyComposerContext.push(entry);
        }
        this.host.stickyComposerRenderUi.renderStickyComposer();
    }

    createStickyComposerAttachHandlers(uploadTargetDir?: URI, userMcpScope?: string): MobileComposerAttachHandlers {
        return {
            uploadTargetDir,
            userMcpScope,
            insertComposerSkill: skillName => {
                this.insertComposerSkillInDraft(
                    'sticky',
                    skillName,
                    () => this.host.stickyComposerDraft,
                    value => { this.host.stickyComposerDraft = value; },
                    () => { this.host.stickyComposerRenderUi.renderStickyComposer(); },
                );
            },
            attachedPluginIds: () => new Set(composerPluginIds(this.host.stickyComposerContext)),
            setComposerPlugin: (plugin, attached) => {
                if (attached) {
                    attachComposerPlugin(this.host.stickyComposerContext, plugin);
                } else {
                    detachComposerPlugin(this.host.stickyComposerContext, plugin.id);
                }
                this.mentionByName('sticky', plugin.name, attached);
                this.host.stickyComposerRenderUi.renderStickyComposer();
            },
            setComposerMcp: (server, attached) => {
                if (attached) {
                    attachComposerMcp(this.host.stickyComposerContext, server);
                } else {
                    detachComposerMcp(this.host.stickyComposerContext, server.id);
                }
                // The menu stays open on its switches: the composer is not rebuilt under it.
                this.mentionByName('sticky', server.name, attached);
            },
            appendOptimistic: entry => {
                this.mentionByName('sticky', composerEntryFileName(entry), true);
                this.host.stickyComposerContext.push(entry);
                this.host.stickyComposerRenderUi.renderStickyComposer();
            },
            finalizeOptimistic: (id, request, attachment) => {
                const entry = this.host.stickyComposerContext.find(item => item.id === id);
                if (!entry) {
                    return;
                }
                finalizeComposerContextEntry(entry, request, attachment);
                this.host.stickyComposerRenderUi.renderStickyComposer();
            },
            removeOptimistic: (id, error) => {
                const index = this.host.stickyComposerContext.findIndex(item => item.id === id);
                if (index < 0) {
                    return;
                }
                this.mentionByName('sticky', composerEntryFileName(this.host.stickyComposerContext[index]), false);
                revokeComposerContextPreview(this.host.stickyComposerContext[index]);
                this.host.stickyComposerContext.splice(index, 1);
                this.host.stickyComposerRenderUi.renderStickyComposer();
                showDeviceAttachFailed(error);
            },
        };
    }
    createTranscriptComposerAttachHandlers(uploadTargetDir?: URI): MobileComposerAttachHandlers {
        return {
            uploadTargetDir,
            // A conversation that does not exist yet (the idle Agents shell, a new chat) keeps its switches in the project scope.
            userMcpScope: QaapUserMcpAttachmentStore.composerScope(this.host.transcriptComposerProject?.id, this.host.transcriptComposerSummary),
            insertComposerSkill: skillName => {
                this.insertComposerSkillInDraft(
                    'transcript',
                    skillName,
                    () => this.host.transcriptComposerDraft,
                    value => { this.host.transcriptComposerDraft = value; },
                    () => { this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer(); },
                );
            },
            attachedPluginIds: () => new Set(composerPluginIds(this.host.transcriptComposerContext)),
            setComposerPlugin: (plugin, attached) => {
                if (attached) {
                    attachComposerPlugin(this.host.transcriptComposerContext, plugin);
                } else {
                    detachComposerPlugin(this.host.transcriptComposerContext, plugin.id);
                }
                this.mentionByName('transcript', plugin.name, attached);
                this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
            },
            setComposerMcp: (server, attached) => {
                if (attached) {
                    attachComposerMcp(this.host.transcriptComposerContext, server);
                } else {
                    detachComposerMcp(this.host.transcriptComposerContext, server.id);
                }
                // The menu stays open on its switches: the composer is not rebuilt under it.
                this.mentionByName('transcript', server.name, attached);
            },
            appendOptimistic: entry => {
                this.mentionByName('transcript', composerEntryFileName(entry), true);
                this.host.transcriptComposerContext.push(entry);
                this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
            },
            finalizeOptimistic: (id, request, attachment) => {
                const entry = this.host.transcriptComposerContext.find(item => item.id === id);
                if (!entry) {
                    return;
                }
                finalizeComposerContextEntry(entry, request, attachment);
                this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
            },
            removeOptimistic: (id, error) => {
                const index = this.host.transcriptComposerContext.findIndex(item => item.id === id);
                if (index < 0) {
                    return;
                }
                this.mentionByName('transcript', composerEntryFileName(this.host.transcriptComposerContext[index]), false);
                revokeComposerContextPreview(this.host.transcriptComposerContext[index]);
                this.host.transcriptComposerContext.splice(index, 1);
                this.host.transcriptStickyComposerUi.remountTranscriptStickyComposer();
                showDeviceAttachFailed(error);
            },
        };
    }
    protected liveComposerInput(composer: 'sticky' | 'transcript'): HTMLTextAreaElement | undefined {
        const host = composer === 'sticky' ? this.host.stickyComposerHost : this.host.transcriptComposerHost;
        const input = host?.querySelector<HTMLTextAreaElement>('.theia-mobile-projects-sticky-composer-input');
        return input?.isConnected ? input : undefined;
    }

    /** Writes a name at the caret, where the message refers to it («what is wrong in image.png»), or takes it out. */
    protected mentionByName(composer: 'sticky' | 'transcript', name: string | undefined, mentioned: boolean): void {
        const input = this.liveComposerInput(composer);
        if (!name || !input || mentioned && QaapComposerInlineTokens.has(input.value, name)) {
            return;
        }
        if (mentioned) {
            const next = QaapComposerInlineTokens.insertToken(input.value, input.selectionStart ?? input.value.length, QaapComposerInlineTokens.fileText(name));
            writeComposerInput(input, next.value, next.caret);
            return;
        }
        const value = QaapComposerInlineTokens.removeFile(input.value, name);
        if (value !== input.value) {
            writeComposerInput(input, value, Math.min(input.selectionStart ?? value.length, value.length));
        }
    }

    hasPendingComposerAttachments(): boolean {
        return hasPendingComposerContextEntries(this.host.stickyComposerContext)
            || hasPendingComposerContextEntries(this.host.transcriptComposerContext);
    }
    /**
     * Attaches files dragged onto the home/repos sticky composer. Creates the same optimistic
     * handlers as the attach picker so chips appear instantly and finalize/fail identically.
     */
    dropStickyComposerFiles(project: MobileProjectEntry, files: readonly File[], uploadTargetDir?: URI): void {
        console.log('[qaap-drop] dropStickyComposerFiles', {
            hasDropFn: !!this.host.dropComposerFiles,
            fileCount: files.length,
            uploadTargetDir: uploadTargetDir?.toString(),
            projectUri: project.uri?.toString(),
        });
        if (!this.host.dropComposerFiles || files.length === 0) {
            console.log('[qaap-drop] dropStickyComposerFiles BAILING', { hasDropFn: !!this.host.dropComposerFiles, fileCount: files.length });
            return;
        }
        try {
            this.host.dropComposerFiles(
                Array.from(files),
                this.createStickyComposerAttachHandlers(uploadTargetDir ?? project.uri),
            );
        } catch (error) {
            console.error('[qaap-drop] dropStickyComposerFiles ERROR', error);
            showDeviceAttachFailed(error);
        }
    }
    /** Attaches files dragged onto the transcript overlay composer. */
    dropTranscriptComposerFiles(project: MobileProjectEntry, files: readonly File[], uploadTargetDir?: URI): void {
        if (!this.host.dropComposerFiles || files.length === 0) {
            return;
        }
        try {
            this.host.dropComposerFiles(
                Array.from(files),
                this.createTranscriptComposerAttachHandlers(uploadTargetDir),
            );
        } catch (error) {
            showDeviceAttachFailed(error);
        }
    }
    notifyPendingComposerAttachments(): void {
        MobileSnackbar.show(
            nls.localize(
                'qaap/mobileProjects/stickyComposerAttachmentsPending',
                'Wait for attachments to finish preparing before sending.',
            ),
            { kind: 'warning', duration: 2600 },
        );
    }
    formatComposerContextEntry(entry: StickyComposerContextEntry): StickyComposerContextChipView {
        // An uploaded attachment's request only names its stored id: its chip comes from the entry (file name, thumbnail).
        const fromProvider = entry.plugin || entry.attachment || composerAttachmentIdFromRequest(entry.request)
            ? undefined
            : this.host.formatContextChip?.(entry.request);
        if (!fromProvider) {
            return resolveStickyComposerContextEntry(entry);
        }
        // The host provider only sees `entry.request`, so a pending attachment's local blob preview,
        // pending flag and device file name are lost. Merge them back so the miniature renders.
        return applyComposerContextEntryPreview(fromProvider, entry);
    }
    resolveComposerMentionOptions(
        backendAgents: readonly QaapAgentTaskAgentOption[],
        coderOnly = false,
    ): StickyComposerTokenOption[] {
        const coder = this.host.stickyComposerAgentsUi.getOfferableCoderAgent();
        const agents = coderOnly ? [] : this.mentionableAgents(backendAgents);
        this.loadMentionModels(agents.map(agent => agent.id));
        return buildStickyComposerMentionOptions(
            agents.map(agent => ({ id: agent.id, label: agent.label, models: this.mentionModels.get(agent.id)?.models })),
            coder ? { name: coder.name } : undefined,
        );
    }

    /** The harnesses a turn can run with now; all of them while none is known to be ready. */
    protected mentionableAgents(backendAgents: readonly QaapAgentTaskAgentOption[]): readonly QaapAgentTaskAgentOption[] {
        const agents = listQaapComposerPickerAgents(backendAgents, this.host.stickyComposerAgentsUi.getDisabledHarnessIds?.() ?? []);
        const ready = agents.filter(agent => agent.available && agent.connectionState !== 'disconnected');
        return ready.length > 0 ? ready : backendAgents;
    }

    isMentionLoading(): boolean {
        return !!this.mentionModelsLoading;
    }

    /** Asks each harness for its models, one after another as the model picker does; the open menu repaints with each answer. */
    protected loadMentionModels(agentIds: readonly string[]): void {
        const sheets = this.host.stickyComposerSheetsUi;
        const stale = agentIds.filter(id => Date.now() - (this.mentionModels.get(id)?.loadedAt ?? 0) > MENTION_MODELS_TTL_MS);
        if (!sheets || this.mentionModelsLoading || stale.length === 0) {
            return;
        }
        this.mentionModelsLoading = true;
        const load = async (): Promise<void> => {
            for (const id of stale) {
                const { models, loadFailed } = await sheets.resolveModelsForAgentPickerSafe(id);
                // A failed answer keeps the last list, and waits like a good one instead of being asked again at each repaint.
                this.mentionModels.set(id, { models: loadFailed ? this.mentionModels.get(id)?.models ?? [] : models, loadedAt: Date.now() });
                this.fireTokenOptionsChanged();
            }
        };
        void load().finally(() => {
            this.mentionModelsLoading = false;
            this.fireTokenOptionsChanged();
        });
    }
    resolveComposerSkillOptions(): StickyComposerTokenOption[] {
        return buildStickyComposerSkillOptions(this.host.getComposerSkills?.() ?? []);
    }
    resolveComposerSlashMenuSections(): StickyComposerSlashSection[] {
        const summary = this.host.transcriptOpenSummary ?? this.host.transcriptComposerSummary;
        const canFork = !!summary && !isAgentsHubIdleConversationSummary(summary);
        return buildStickyComposerSlashSections({
            skills: this.host.getComposerSkills?.() ?? [],
            canFork,
            canManagePlugins: !!this.host.openAiConfigurationSheet,
            pluginsMarketplace: isQaapPluginsMarketplaceEnabled(),
        });
    }
    protected insertComposerSkillInDraft(
        composer: 'sticky' | 'transcript',
        skillName: string,
        getDraft: () => string,
        setDraft: (value: string) => void,
        rerender: () => void,
    ): void {
        const token = QaapComposerInlineTokens.skillText(skillName);
        const input = this.liveComposerInput(composer);
        if (input) {
            const next = QaapComposerInlineTokens.insertToken(input.value, input.selectionStart ?? input.value.length, token);
            writeComposerInput(input, next.value, next.caret);
            input.focus();
            return;
        }
        const draft = getDraft();
        setDraft(QaapComposerInlineTokens.insertToken(draft, draft.length, token).value);
        rerender();
    }
}

