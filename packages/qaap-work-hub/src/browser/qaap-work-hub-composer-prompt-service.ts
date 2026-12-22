// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { ApplicationShell } from '@theia/core/lib/browser/shell/application-shell';
import { Disposable } from '@theia/core/lib/common/disposable';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { MessageService } from '@theia/core/lib/common/message-service';
import { nls } from '@theia/core/lib/common/nls';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import { createConversation, createConversationRequestId, QaapDirtyWorkspaceError } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { retryAfterDirtyWorkspace, type QaapDirtyWorkspaceRetryOptions } from './mobile-projects-workspace-dirty-dialog';
import {
    fetchAgentTaskListAll,
    reconcileSelectedAgent,
    type QaapCreateAgentTaskQaiqModel,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import { resolveAgentDisplayLabel } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import { confirmPaidModelSend, resolveSendAgentModel, warnBlockedSend } from '@theia/qaap-composer/lib/browser/qaap-paid-model-send-confirm';
import type {
    QaapAttachComposerContextArgs,
    QaapAttachComposerImageAttachment,
    QaapWorkHubPickAgentAndSubmitPromptOptions,
    QaapWorkHubSubmitComposerPromptOptions,
} from '@theia/qaap-composer/lib/common/qaap-work-hub-composer-prompt';
import type { MobileProjectsPanel } from './mobile-projects-panel';

/**
 * Routes external prompts (Element Inspector, etc.) to the Work Hub agent currently
 * selected in the sticky composer — never to the legacy Theia Chat `@coder` path.
 */
@injectable()
export class QaapWorkHubComposerPromptService {

    protected readonly panels = new Set<MobileProjectsPanel>();

    /**
     * The submit currently creating a conversation, or whose create failed. A retry of the same prompt in the
     * same cwd reuses its idempotency key so the server returns the conversation a slow attempt already created.
     */
    protected pendingSubmit: { prompt: string; cwd: string; clientRequestId: string } | undefined;

    @inject(ApplicationShell)
    protected readonly shell: ApplicationShell;

    @inject(WorkspaceService)
    protected readonly workspaceService: WorkspaceService;

    @inject(FileService)
    protected readonly fileService: FileService;

    @inject(MessageService)
    protected readonly messages: MessageService;

    protected readonly selectedProjectCwdEmitter = new Emitter<string | undefined>();

    /** Fires when the project a tracked Work Hub panel names (header label / composer chip) changes. */
    readonly onDidChangeSelectedProjectCwd: Event<string | undefined> = this.selectedProjectCwdEmitter.event;

    trackPanel(panel: MobileProjectsPanel): Disposable {
        this.panels.add(panel);
        const subscription = panel.onDidChangeSelectedProjectCwd(cwd => this.selectedProjectCwdEmitter.fire(cwd));
        // A panel tracked after its first render still announces the project it already shows.
        this.selectedProjectCwdEmitter.fire(panel.resolveSelectedProjectCwd());
        return Disposable.create(() => {
            subscription.dispose();
            this.panels.delete(panel);
        });
    }

    /**
     * Local folder of the project the on-screen Work Hub names right now (the one agent turns from the landing
     * composer run in), or `undefined` when no panel is tracked or none has a resolvable project.
     */
    resolveSelectedProjectCwd(): string | undefined {
        for (const panel of this.panelsByDisplayPriority()) {
            const cwd = panel.resolveSelectedProjectCwd();
            if (cwd) {
                return cwd;
            }
        }
        return undefined;
    }

    /**
     * Panels ranked by REAL on-screen presence. Multiple panels can report
     * {@link MobileProjectsPanel.isVisible} true at once (home + workspace instances share the
     * flag lifecycle), and dispatching an external submit to an off-screen panel opens the
     * conversation in a detached DOM while the visible hub keeps its idle landing. The panel
     * whose root is connected and laid out must always win.
     */
    protected panelsByDisplayPriority(): MobileProjectsPanel[] {
        // getClientRects over offsetParent: the hub root is position:fixed, whose offsetParent
        // is null even while displayed. A detached root has no client rects either way.
        const displayed = (panel: MobileProjectsPanel): boolean => {
            const node = panel.node;
            return !!node?.isConnected && !node.hidden && node.getClientRects().length > 0;
        };
        const connected = (panel: MobileProjectsPanel): boolean => !!panel.node?.isConnected;
        return [...this.panels].sort((left, right) =>
            Number(displayed(right)) - Number(displayed(left))
            || Number(connected(right)) - Number(connected(left))
            || Number(right.isVisible()) - Number(left.isVisible()));
    }

    async submitPrompt(prompt: string, options: QaapWorkHubSubmitComposerPromptOptions = {}): Promise<void> {
        const text = typeof prompt === 'string' ? prompt.trim() : '';
        if (!text) {
            return;
        }
        const ordered = this.panelsByDisplayPriority();
        for (const panel of ordered) {
            if (await panel.submitExternalComposerPrompt(text, options)) {
                return;
            }
        }
        await this.submitViaHttp(text, options);
    }

    /**
     * Show the agent/model picker, then submit with the chosen agent.
     * Falls back to immediate submit with the stored/default agent when no panel is available.
     */
    async pickAgentAndSubmitPrompt(
        prompt: string,
        options: QaapWorkHubPickAgentAndSubmitPromptOptions = {},
    ): Promise<void> {
        const text = typeof prompt === 'string' ? prompt.trim() : '';
        if (!text) {
            return;
        }
        const ordered = this.panelsByDisplayPriority();
        for (const panel of ordered) {
            if (panel.pickAgentAndSubmitExternalPrompt(text, options)) {
                return;
            }
        }
        // No Work Hub panel — submit with the stored agent rather than blocking the user.
        await this.submitViaHttp(text);
    }

    /**
     * Attach a removable context chip to the active Work Hub composer.
     * When {@link QaapAttachComposerContextArgs.submit} is true, also sends a message
     * that includes the context to the current chat.
     */
    async attachComposerContext(args: QaapAttachComposerContextArgs): Promise<boolean> {
        const ordered = this.panelsByDisplayPriority();
        for (const panel of ordered) {
            if (args.submit) {
                if (await panel.sendExternalComposerContext(args)) {
                    return true;
                }
            } else if (panel.attachExternalComposerContext(args)) {
                return true;
            }
        }
        this.messages.warn(nls.localize(
            'qaap/workHub/attachComposerUnavailable',
            'Open Work Hub before attaching preview feedback to the composer.',
        ));
        return false;
    }

    /** Attach one or more inline images (e.g. a Device panel screenshot) to the active Work Hub composer. */
    async attachComposerImages(images: readonly QaapAttachComposerImageAttachment[]): Promise<boolean> {
        const ordered = this.panelsByDisplayPriority();
        for (const panel of ordered) {
            if (await panel.attachExternalComposerImages(images)) {
                return true;
            }
        }
        this.messages.warn(nls.localize(
            'qaap/workHub/attachComposerImagesUnavailable',
            'Open Work Hub before attaching images to the composer.',
        ));
        return false;
    }

    protected async submitViaHttp(
        prompt: string,
        options: QaapWorkHubSubmitComposerPromptOptions = {},
    ): Promise<void> {
        const cwd = await this.resolveWorkspaceCwd();
        if (!cwd) {
            this.messages.warn(nls.localize(
                'qaap/workHub/composerPromptNoWorkspace',
                'Open a workspace project before asking the agent.',
            ));
            return;
        }
        const agent = options.agentId ?? await this.resolveDefaultAgentId(cwd);
        if (!agent) {
            this.messages.warn(nls.localize('qaap/workHub/composerPromptNoAgent', 'Connect a coding agent before asking.'));
            return;
        }
        const modelResolution = await resolveSendAgentModel(agent, cwd, options.agentModel);
        if (!modelResolution.ok) {
            // Fail closed: a picker agent with no chosen model never sends on the CLI default.
            if (modelResolution.reason) {
                warnBlockedSend(modelResolution, resolveAgentDisplayLabel(agent));
                return;
            }
            this.messages.warn(nls.localize('qaap/composer/chooseModelForAgent', 'Choose a model for {0}', agent));
            return;
        }
        const agentModel = modelResolution.model;
        // A paid model asks once per project per browser session before the first prompt is sent.
        if (!await confirmPaidModelSend(cwd, agentModel, agent)) {
            return;
        }
        const retry = this.pendingSubmit?.prompt === prompt && this.pendingSubmit.cwd === cwd ? this.pendingSubmit : undefined;
        const clientRequestId = retry?.clientRequestId ?? createConversationRequestId();
        this.pendingSubmit = { prompt, cwd, clientRequestId };
        const create = (extra: QaapDirtyWorkspaceRetryOptions = {}) => createConversation({
            cwd,
            clientRequestId,
            agent,
            title: prompt,
            message: prompt,
            ...(agentModel ? { agentModel, qaiqModel: agentModel } : {}),
            autoBranch: extra.isolation || extra.acceptDirty ? extra.autoBranch : this.shell?.canSaveAll() === false ? 'clean' : 'editing',
            ...(extra.isolation ? { isolation: extra.isolation } : {}),
            ...(extra.acceptDirty ? { acceptDirty: true } : {}),
        });
        try {
            // A shared tree with uncommitted changes asks first (409 dirty_workspace): Start clean or Continue here.
            const created = await create().catch(error => {
                if (error instanceof QaapDirtyWorkspaceError) {
                    return retryAfterDirtyWorkspace(error, create, undefined, cwd);
                }
                throw error;
            });
            if (this.pendingSubmit?.clientRequestId === clientRequestId) {
                this.pendingSubmit = undefined;
            }
            if (!created) {
                // Cancelled on the dirty-workspace dialog: nothing was created.
                return;
            }
            if (created.branchOffline) {
                this.messages.warn(nls.localize('qaap/chatBranch/offline', 'Could not refresh the remote. Using the local branch.'));
            }
            if (created.startedFrom) {
                this.messages.info(nls.localize('qaap/chatBranch/startedFrom', 'Started from {0}', created.startedFrom), { timeout: 6000 });
            } else {
                this.messages.info(nls.localize('qaap/workHub/composerPromptStarted', 'Task started with {0}.', agent));
            }
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            this.messages.error(nls.localize(
                'qaap/workHub/composerPromptFailed',
                'Could not start task: {0}',
                detail,
            ));
        }
    }

    /** The stored or configured harness for `cwd`, else the first available one; undefined when none is installed. */
    protected async resolveDefaultAgentId(cwd: string): Promise<string | undefined> {
        try {
            const snapshot = await fetchAgentTaskListAll();
            return reconcileSelectedAgent(undefined, snapshot.agents, snapshot.defaultAgent, cwd);
        } catch {
            return undefined;
        }
    }

    protected async resolveWorkspaceCwd(): Promise<string | undefined> {
        const root = this.workspaceService.tryGetRoots()[0];
        if (!root) {
            return undefined;
        }
        return this.fileService.fsPath(root.resource);
    }
}

export type { QaapCreateAgentTaskQaiqModel };
