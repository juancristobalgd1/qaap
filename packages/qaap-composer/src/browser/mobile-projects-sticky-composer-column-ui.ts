// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    createComposerAgentNotice, dismissQuotaNotice, formatQuotaNotice, isQuotaNoticeDismissed, startQuotaNoticeCountdown, type ComposerAgentNoticeAction,
} from './qaap-composer-agent-notice';
import { QaapComposerStopClickGuard, resolveQaapComposerSendControl } from '../common/qaap-composer-send-stop';
import { nls } from '@theia/core/lib/common/nls';
import { Disposable } from '@theia/core/lib/common/disposable';
import { attachQaapScrollEdgeFades } from '@theia/qaap-mobile-shell/lib/browser/qaap-scroll-edge-fades';
import { attachStickyComposerInputEdgeFades } from './mobile-projects-sticky-composer-input-edge-fades';
import type { QaapComposerSurface } from '../common/qaap-composer-surface';
import {
    attachStickyComposerMentionUi,
    type StickyComposerTokenOption,
    type StickyComposerPullRequestTarget,
} from '../common/qaap-sticky-composer-mention';
import type { StickyComposerSlashSection } from '../common/qaap-sticky-composer-slash-menu';
import { registerComposerImprovePromptAction } from './qaap-composer-improve-prompt-action';
import {
    QaapComposerInlineTokens,
    type QaapComposerPullRequestState,
    type QaapComposerSentDraft,
} from '../common/qaap-composer-inline-tokens';
import { attachStickyComposerSyntaxHighlight } from '../common/qaap-sticky-composer-syntax-highlight';
import { formatQaiqModelSelectionLabel } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-model-catalog';
import { populateAgentToolbarButton } from '@theia/qaap-agents-ui/lib/browser/qaap-agent-ui';
import { QaapAgentEffort } from '@theia/qaap-shared-core/lib/common/qaap-agent-effort';
import { createPastedTextFile, shouldConvertPastedTextToAttachment } from '@theia/qaap-shared-core/lib/common/qaap-composer-paste-attachment';
import { QaapElementBoundDisposables } from '@theia/qaap-shared-core/lib/common/qaap-element-bound-disposables';
import { resolveComposerEffortLevel } from '../common/qaap-composer-effort';
import { formatQaiqModelIdShortLabel } from '@theia/qaap-shared-core/lib/common/qaap-qaiq-model-catalog';
import { QAAP_MODEL_LABELS_CHANGED_EVENT } from './mobile-projects-sticky-composer-agents-ui';
import { resolveComposerEnterDeliveryOverride } from '@theia/qaap-transcript-overlay/lib/browser/qaap-composer-delivery-mode';
import {
    renderStickyComposerContextStrip,
    type StickyComposerContextChipView,
    composerEntryFileName,
    writeComposerInput,
} from './qaap-sticky-composer-context-ui';
import { composerInlineContext, type StickyComposerContextEntry } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import { createQaapMcpMark, resolveQaapMcpIconId } from './qaap-recommended-mcp-logos';
import { attachComposerInlineContext } from './qaap-composer-inline-context';
import { getQaapPluginsMarketplaceEntry } from '../common/qaap-plugins-marketplace-entry';
import type { AIVariableResolutionRequest } from '@theia/ai-core';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import { bindStickyComposerControlClick } from '../common/qaap-sticky-composer-control-click';
import {
    handleStickyComposerPromptHistoryKeydown,
    recordStickyComposerPromptSubmission,
} from './qaap-sticky-composer-prompt-history';
import {
    createStickyComposerSendIcon,
} from './mobile-projects-sticky-composer-send-icon';
import {
    attachQaapComposerPromptSuggestion,
    type QaapComposerPromptSuggestionController,
    type QaapComposerPromptSuggestionSource,
} from './qaap-composer-prompt-suggestion';

/** Window listeners of composer agent pills, released once their pill leaves the DOM. */
const modelLabelListeners = new QaapElementBoundDisposables();

export interface MobileProjectsStickyComposerColumnHost {
    stickyComposerAgentsUi: import('./mobile-projects-sticky-composer-agents-ui').MobileProjectsStickyComposerAgentsUi;
    stickyComposerWorkspaceUi: import('./mobile-projects-sticky-composer-workspace-ui').MobileProjectsStickyComposerWorkspaceUi;
    resolveAttachmentPreview?: (item: AIVariableResolutionRequest) => Promise<string | undefined>;
}

/** Keep the running turn's mode and approval visible without exposing editable controls. */
export function syncStickyComposerRunPermissions(
    element: HTMLElement,
    textElement: HTMLElement,
    working: boolean,
    resolveLabel?: () => string | undefined,
): void {
    const label = working ? resolveLabel?.() : undefined;
    element.hidden = !label;
    if (label && textElement.textContent !== label) {
        textElement.textContent = label;
        element.title = nls.localize(
            'qaap/mobileProjects/runPermissionsTitle',
            'Permissions for the running turn: {0}',
            label,
        );
    }
}

export class MobileProjectsStickyComposerColumnUi {
    protected readonly draftInputs = new WeakMap<HTMLElement, HTMLTextAreaElement>();

    constructor(protected readonly host: MobileProjectsStickyComposerColumnHost) { }

    focusDraft(host: HTMLElement): boolean {
        const column = host.querySelector<HTMLElement>('.theia-mobile-projects-sticky-composer-column');
        const input = column ? this.draftInputs.get(column) : undefined;
        if (!input || input.disabled || !input.isConnected) {
            return false;
        }
        input.focus();
        return true;
    }

    buildStickyComposerColumn(options: {
        project: MobileProjectEntry;
        surface?: QaapComposerSurface;
        agentLocked?: boolean;
        getContext: () => StickyComposerContextEntry[];
        clearContext: () => void;
        removeContextItem: (index: number) => void;
        formatContextChip: (item: StickyComposerContextEntry) => StickyComposerContextChipView;
        changesPill?: HTMLElement;
        getDraft: () => string;
        setDraft: (value: string) => void;
        resolveAgentLabel: () => string;
        resolveAgentId: () => string;
        resolveAgentModel?: () => { readonly vendor: string; readonly modelId: string } | undefined;
        composerCwd?: string;
        /** Harness the approval preset applies to; a harness that cannot ask shows its effective mode. */
        /** "Until done" goal-loop toggle; VPS agent (task) surface only. */
        canSubmit: boolean;
        /** True while Send must not submit (a Stop is unacknowledged, or the conversation is read-only here). */
        isSubmitBlocked?: () => boolean;
        /** True while a follow-up waits for the answer of the computer that runs the task: Send shows a spinner. */
        isSendInFlight?: () => boolean;
        /**
         * True while a Stop for this conversation is unacknowledged: the blocked Send reads "Stopping…". Defaults to
         * {@link isSubmitBlocked}; a block for another reason (a conversation that moved to the other side) must not read
         * as a Stop that never ends.
         */
        isStopPending?: () => boolean;
        /** Attachments still uploading: Send keeps the draft in the input and reports through `onSubmitBlocked`. */
        hasPendingAttachments?: () => boolean;
        /** True when a Stop expired while the server still streams: the Stop control is offered again. */
        isStopRetryable?: () => boolean;
        isAgentWorking?: () => boolean;
        /**
         * True while the task runs on a linked computer: the harness of this side is not the one that runs it, so the composer
         * shows no harness hint or Connect badge and offers no Steer. Read when the composer is built.
         */
        isRemoteControlled?: () => boolean;
        /**
         * Read-only "permissions in effect" line (e.g. `Build · Request approval`) shown while the
         * agent works, when the Mode / Approval / Until done controls are not available.
         */
        resolveRunPermissionsLabel?: () => string | undefined;
        isAgentBeamIdle?: () => boolean;
        onStop?: () => void;
        /** Conversation the composer belongs to; its Stop click guard carries over to the next build of the composer. */
        conversationId?: string;
        stopLabel?: string;
        onAttach: (anchor: HTMLElement) => void;
        /** Drag-and-drop files onto the composer — attaches them with optimistic chips. */
        onDropFiles?: (files: File[], uploadTargetDir?: import('@theia/core').URI) => void;
        /** Settings → General "Auto-convert long text": read at paste time so a toggle applies at once. */
        isAutoConvertLongPasteEnabled?: () => boolean;
        onOpenAgentSheet: (anchor: HTMLButtonElement) => void;
        /** Opens the harness install / sign-in dialog from the composer's inline status hint. */
        onConnectAgent?: (agentId: string) => void;
        /** One tap to another agent while the chosen one is out of quota. */
        onUseAgent?: (agentId: string) => void;
        /** Alt+Enter submit — bypasses the queue and dispatches as a parallel run. */
        onSubmitParallel?: (draft: string, sent?: QaapComposerSentDraft) => void;
        /** Cmd/Ctrl+Enter submit — cancels the running agent and sends immediately. */
        onSubmitInterrupt?: (draft: string, sent?: QaapComposerSentDraft) => void;
        onSubmitBlocked?: () => void;
        afterInputChange?: () => void;
        sendLabel?: string;
        onSendControlMounted?: (refresh: () => void) => void;
        onImprovePrompt?: (context: import('./qaap-composer-prompt-improve-handler').StickyComposerImprovePromptContext) => void;
        inputPlaceholder?: string;
        /** Label above the input for a draft that was restored, not sent (see qaap-composer-restored-draft). */
        getMentionOptions?: () => readonly StickyComposerTokenOption[];
        /** The models of the `@` menu are still loading. */
        isMentionLoading?: () => boolean;
        /** The `#` menu: the project's pull requests. */
        getVariableOptions?: () => readonly StickyComposerTokenOption[];
        /** Harness ids a hand-typed `@claude` may name. */
        getMentionAgentIds?: () => readonly string[];
        /** State of a pull request named in the draft (its colour and icon). */
        getPullRequestState?: (pullRequestNumber: number) => QaapComposerPullRequestState | undefined;
        /** The side button of a `#` row: shows that pull request next to the chat. */
        onOpenPullRequest?: (pullRequest: StickyComposerPullRequestTarget) => void;
        /** Options that load later repaint the open menu. */
        subscribeTokenOptionsChanged?: (listener: () => void) => { dispose(): void };
        getSkillOptions?: () => readonly StickyComposerTokenOption[];
        getSlashMenuSections?: () => readonly StickyComposerSlashSection[];
        onSlashAction?: (actionId: import('../common/qaap-sticky-composer-slash-menu').StickyComposerSlashActionId, prompt: string) => void | Promise<void>;
        getInstalledMcpServerSlugs?: () => readonly string[];
        onInstallMcpPlugin?: (pluginId: string) => void | Promise<void>;
        onRemoveMcpServer?: (slug: string) => void | Promise<void>;
        onBrowseMcpMarketplace?: () => void | Promise<void>;
        getSkillNames?: () => readonly string[];
        transcriptOverlay?: boolean;
        /** The harness's predicted next prompt for this conversation, shown as ghost text in the empty input. */
        getPromptSuggestion?: () => QaapComposerPromptSuggestionSource | undefined;
        /** Calls `listener` when that suggestion may have changed (released with the input). */
        subscribePromptSuggestion?: (listener: () => void) => Disposable;
    } & ({
        /** `sent` carries the original draft and the agent and model selected by the last mention. */
        onSubmit: (draft: string, sent?: QaapComposerSentDraft) => void;
        onSubmitWithValidation?: never;
    } | {
        onSubmit?: never;
        /** Call accept after synchronous validation and before starting the task. */
        onSubmitWithValidation: (draft: string, sent: QaapComposerSentDraft, accept: () => void) => void;
    })): HTMLElement {
        const column = document.createElement('div');
        column.className = 'theia-mobile-projects-sticky-composer-column';
        // The handoff sync compares this with the lease to remount the composer when a task moves to or from a computer.
        column.dataset.qaapRemoteControlled = options.isRemoteControlled?.() === true ? 'true' : 'false';
        const contextItems = options.getContext();
        const hasAttachments = contextItems.some(entry => !composerInlineContext(entry));
        if (hasAttachments) {
            column.classList.add('theia-mod-has-context');
        }

        if (options.surface) {
            column.classList.add(`theia-mod-surface-${options.surface}`);
        }

        const wrap = document.createElement('div');
        wrap.className = 'theia-mobile-projects-sticky-composer-inner';

        const attachBtn = document.createElement('button');
        attachBtn.type = 'button';
        attachBtn.className = 'theia-mobile-projects-sticky-composer-attach';
        const attachLabel = nls.localize('theia/ai/chat-ui/attachToContext', 'Attach elements to context');
        attachBtn.title = attachLabel;
        attachBtn.setAttribute('aria-label', attachLabel);
        attachBtn.innerHTML = '<span class="codicon codicon-add" aria-hidden="true"></span>';
        attachBtn.setAttribute('aria-haspopup', 'menu');
        attachBtn.setAttribute('aria-expanded', 'false');
        if (hasAttachments) {
            attachBtn.classList.add('theia-mod-has-context');
        }
        bindStickyComposerControlClick(attachBtn, ev => {
            ev.stopPropagation();
            options.onAttach(attachBtn);
        });

        // A task on a linked computer: the cloud harness is not the one that runs it, so no harness status is shown for it.
        const remoteControlled = column.dataset.qaapRemoteControlled === 'true';
        const agentBtn = document.createElement('button');
        agentBtn.type = 'button';
        agentBtn.className = 'theia-mobile-projects-sticky-composer-agent';
        const agentLabel = options.resolveAgentLabel();
        const agentId = options.resolveAgentId();
        const agentModel = options.resolveAgentModel?.()
            ?? this.host.stickyComposerAgentsUi.resolveStickyComposerAgentModel(
                agentId,
                options.project,
                options.composerCwd,
            );
        const modelLabel = agentModel ? formatQaiqModelSelectionLabel(agentModel) : undefined;
        // While the agent catalog warms up the label is the generic placeholder "Agent": an aria label of
        // "Agent: Agent" read as broken (QA), so name the wait instead.
        const agentPending = agentLabel === nls.localize('qaap/mobileProjects/stickyComposerAgentPending', 'Agent');
        if (agentPending) {
            agentBtn.title = nls.localize('qaap/mobileProjects/stickyComposerAgentLoading', 'Loading agents…');
        } else if (modelLabel) {
            agentBtn.title = nls.localize('qaap/mobileProjects/stickyComposerAgentWithModel', 'Agent: {0}, model: {1}', agentLabel, modelLabel);
        } else {
            agentBtn.title = nls.localize('qaap/mobileProjects/stickyComposerAgent', 'Agent: {0}', agentLabel);
        }
        agentBtn.setAttribute('aria-label', agentBtn.title);
        // The pill paints the catalog name when known, else a readable form of the slug; it repaints when labels arrive.
        const paintAgentPill = (): void => {
            // The pill shows the model name only: `cohere/north-mini-code:free` → `north-mini-code:free`
            // (Pi and router catalogs label models with their provider path, which eats the row).
            const rawCatalogLabel = agentModel
                ? this.host.stickyComposerAgentsUi.resolveModelLabel(agentModel.modelId)
                : undefined;
            const catalogLabel = rawCatalogLabel && /^[\w.@~-]+(\/[\w.@~:-]+)+$/.test(rawCatalogLabel.trim())
                ? formatQaiqModelIdShortLabel(rawCatalogLabel)
                : rawCatalogLabel;
            populateAgentToolbarButton(agentBtn, {
                agentId,
                label: agentLabel,
                agentModel: agentModel
                    ? { ...agentModel, label: catalogLabel ?? formatQaiqModelIdShortLabel(agentModel.modelId) }
                    : undefined,
                connectionState: !remoteControlled && this.host.stickyComposerAgentsUi.isAgentDisconnected(agentId) ? 'disconnected' : undefined,
            });
            const effortLevel = resolveComposerEffortLevel(options.composerCwd, agentId, agentModel?.modelId);
            if (effortLevel) {
                const effort = document.createElement('span');
                effort.className = 'theia-mobile-projects-sticky-composer-agent-effort';
                effort.textContent = QaapAgentEffort.label(effortLevel);
                const chevron = agentBtn.querySelector('.codicon-chevron-down');
                if (chevron) {
                    chevron.before(effort);
                } else {
                    agentBtn.append(effort);
                }
            }
        };
        paintAgentPill();
        const repaintOnLabels = (): void => {
            if (!agentBtn.isConnected) {
                window.removeEventListener(QAAP_MODEL_LABELS_CHANGED_EVENT, repaintOnLabels);
                return;
            }
            paintAgentPill();
        };
        window.addEventListener(QAAP_MODEL_LABELS_CHANGED_EVENT, repaintOnLabels);
        // The labels event is rare: without this the listener (and the whole composer it closes over) outlives every re-render.
        modelLabelListeners.add(agentBtn, Disposable.create(() => window.removeEventListener(QAAP_MODEL_LABELS_CHANGED_EVENT, repaintOnLabels)));
        this.host.stickyComposerAgentsUi.warmModelLabels(agentId);
        if (options.agentLocked) {
            agentBtn.classList.add('theia-mod-locked');
            agentBtn.disabled = true;
        }

        const stage = document.createElement('div');
        stage.className = 'theia-mobile-projects-sticky-composer-stage';

        const inputPanel = document.createElement('div');
        inputPanel.className = 'theia-mobile-projects-sticky-composer-input-wrap theia-mobile-projects-sticky-composer-input-panel theia-mod-codex';

        const input = document.createElement('textarea');
        input.className = 'theia-mobile-projects-sticky-composer-input';
        input.rows = 1;
        input.setAttribute('rows', '1');
        const placeholderAgent = options.resolveAgentLabel();
        input.placeholder = options.inputPlaceholder ?? nls.localize(
            'qaap/mobileProjects/stickyComposerPlaceholder',
            'Message {0} on {1}',
            placeholderAgent,
            options.project.name,
        );
        // Placeholder is only a last-resort accessible name and disappears once a draft exists.
        input.setAttribute('aria-label', input.placeholder);
        input.value = options.getDraft();
        input.disabled = !options.canSubmit;

        const sendBtn = document.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'theia-mobile-projects-sticky-composer-send';
        sendBtn.disabled = true;
        const sendLabel = options.sendLabel ?? nls.localize('qaap/mobileProjects/inlineStart', 'Start');
        sendBtn.title = sendLabel;
        sendBtn.setAttribute('aria-label', sendLabel);
        sendBtn.replaceChildren(createStickyComposerSendIcon());

        const improveBtn = document.createElement('button');
        improveBtn.type = 'button';
        improveBtn.className = 'qaap-composer-improve-btn';
        const improveLabel = nls.localize('qaap/composer/improvePrompt', 'Improve prompt');
        const cancelImproveLabel = nls.localize('qaap/composer/cancelImprovePrompt', 'Cancel prompt improvement');
        improveBtn.title = improveLabel;
        improveBtn.setAttribute('aria-label', improveLabel);
        const improveBloom = document.createElement('div');
        improveBloom.className = 'qaap-border-beam-bloom';
        improveBloom.setAttribute('aria-hidden', 'true');
        improveBtn.append(createStickyComposerImproveIcon(), improveBloom);
        // The button lives in the "+" menu now; the menu runs this same control through the registry.
        registerComposerImprovePromptAction(attachBtn, {
            input,
            hasText: () => input.value.trim().length > 0,
            run: () => improveBtn.click(),
        });

        const expandBtn = document.createElement('button');
        expandBtn.type = 'button';
        expandBtn.className = 'theia-mobile-projects-sticky-composer-input-expand';
        expandBtn.hidden = true;
        expandBtn.setAttribute('aria-expanded', 'false');
        const expandIcon = document.createElement('span');
        expandIcon.className = 'codicon codicon-chevron-down';
        expandIcon.setAttribute('aria-hidden', 'true');
        const expandLabel = document.createElement('span');
        expandLabel.className = 'theia-mobile-projects-sticky-composer-input-expand-label';
        expandBtn.append(expandIcon, expandLabel);

        const runPermissions = document.createElement('div');
        runPermissions.className = 'theia-mobile-projects-sticky-composer-run-permissions';
        runPermissions.setAttribute('role', 'status');
        runPermissions.hidden = true;
        const runPermissionsIcon = document.createElement('span');
        runPermissionsIcon.className = 'codicon codicon-shield';
        runPermissionsIcon.setAttribute('aria-hidden', 'true');
        const runPermissionsText = document.createElement('span');
        runPermissionsText.className = 'theia-mobile-projects-sticky-composer-run-permissions-text';
        runPermissions.append(runPermissionsIcon, runPermissionsText);
        const updateRunPermissions = (working: boolean): void => {
            syncStickyComposerRunPermissions(
                runPermissions,
                runPermissionsText,
                working,
                options.resolveRunPermissionsLabel,
            );
        };

        const steerBtn = document.createElement('button');
        steerBtn.type = 'button';
        steerBtn.className = 'theia-mobile-projects-sticky-composer-steer';
        steerBtn.hidden = true;
        const steerShortcut = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
            ? '⌘↵'
            : 'Ctrl+↵';
        const steerTitle = nls.localize(
            'qaap/mobileProjects/steerNowTitle',
            'Steer now ({0}) — interrupt current turn and apply this instruction immediately',
            steerShortcut,
        );
        steerBtn.title = steerTitle;
        steerBtn.setAttribute('aria-label', steerTitle);
        const steerIcon = document.createElement('span');
        steerIcon.className = 'codicon codicon-zap';
        steerIcon.setAttribute('aria-hidden', 'true');
        const steerText = document.createElement('span');
        steerText.className = 'theia-mobile-projects-sticky-composer-steer-label';
        steerText.textContent = nls.localize('qaap/mobileProjects/steerNowLabel', 'Steer');
        steerBtn.append(steerIcon, steerText);

        const agentNotInstalled = !options.agentLocked && !remoteControlled && this.host.stickyComposerAgentsUi.isAgentNotInstalled?.(agentId) === true;
        const agentDisconnected = !options.agentLocked && !remoteControlled && !agentNotInstalled && this.host.stickyComposerAgentsUi.isAgentDisconnected?.(agentId) === true;
        const quotaPause = !options.agentLocked && !remoteControlled && !agentNotInstalled && !agentDisconnected
            ? this.host.stickyComposerAgentsUi.resolveAgentQuotaPause?.(agentId, options.surface === 'task') : undefined;
        let lastSendIcon: 'send' | 'stop' | 'sending' | undefined;
        let promptSuggestion: QaapComposerPromptSuggestionController | undefined;
        const stopClickGuard = QaapComposerStopClickGuard.forConversation(options.conversationId);
        // Text or attachments: while a turn runs the button sends (queues); only an empty composer stops.
        const hasComposerContent = (): boolean => input.value.trim().length > 0 || options.getContext().length > 0;
        const updateSend = (): void => {
            const has = input.value.trim().length > 0;
            const improving = improveBtn.classList.contains('theia-mod-busy');
            const working = options.isAgentWorking?.() ?? false;
            const beamIdle = working && (options.isAgentBeamIdle?.() ?? false);
            inputPanel.classList.toggle('theia-mod-agent-working', working && !beamIdle);
            inputPanel.classList.toggle('theia-mod-agent-working-idle', beamIdle);
            updateRunPermissions(working);
            const submitBlocked = options.isSubmitBlocked?.() ?? false;
            const stopRetryable = options.isStopRetryable?.() ?? false;
            const stopPending = submitBlocked && (options.isStopPending?.() ?? true);
            // Send waits for the Stop; the Stop control itself returns once that Stop has expired unconfirmed.
            const showStop = resolveQaapComposerSendControl({ working, hasContent: hasComposerContent(), submitBlocked, stopRetryable }) === 'stop';
            stopClickGuard.noteControl(showStop ? 'stop' : 'send');
            const sendLabel = options.sendLabel ?? nls.localize('qaap/mobileProjects/inlineStart', 'Start');
            const stopLabel = options.stopLabel ?? nls.localize('qaap/mobileProjects/cancelTaskRun', 'Cancel run');
            sendBtn.classList.toggle('theia-mod-stop', showStop);
            sendBtn.classList.toggle('theia-mod-ready', !showStop && has && options.canSubmit && !submitBlocked);
            sendBtn.classList.toggle('theia-mod-stopping', stopPending && !stopRetryable);
            // A follow-up on the computer shows a spinner on Send until the computer answers (never while a Stop shows).
            const sendInFlight = !showStop && (options.isSendInFlight?.() ?? false);
            sendBtn.classList.toggle('theia-mod-sending', sendInFlight);
            sendBtn.toggleAttribute('aria-busy', sendInFlight);
            const nextIcon: 'send' | 'stop' | 'sending' = showStop ? 'stop' : sendInFlight ? 'sending' : 'send';
            const pendingAttachments = options.hasPendingAttachments?.() ?? false;
            // A computer runs the task's turns: Steer is not offered there, only Stop (empty draft) or Send.
            const showSteer = working && has && options.canSubmit && !submitBlocked && !pendingAttachments && !!options.onSubmitInterrupt && !remoteControlled;
            steerBtn.hidden = !showSteer;
            steerBtn.disabled = !showSteer;
            if (showStop) {
                sendBtn.disabled = false;
                sendBtn.title = stopLabel;
                sendBtn.setAttribute('aria-label', stopLabel);
                if (lastSendIcon !== nextIcon) {
                    sendBtn.innerHTML = '<span class="codicon codicon-debug-stop" aria-hidden="true"></span>';
                    lastSendIcon = nextIcon;
                }
            } else {
                const stoppingLabel = nls.localize('qaap/mobileProjects/stopAckPending', 'Stopping…');
                const queueLabel = nls.localize('qaap/mobileProjects/queueFollowUp', 'Queue follow-up (Enter)');
                const disabled = !has || !options.canSubmit || submitBlocked;
                const sendingLabel = nls.localize('qaap/mobileProjects/sendingToComputer', 'Sending to your computer…');
                const accessibleLabel = stopPending && !stopRetryable
                    ? stoppingLabel
                    : sendInFlight ? sendingLabel : (working && has && !remoteControlled ? queueLabel : sendLabel);
                let tooltipLabel = accessibleLabel;
                if (stopPending && !stopRetryable) {
                    tooltipLabel = stoppingLabel;
                } else if (sendInFlight) {
                    tooltipLabel = sendingLabel;
                } else if (!options.canSubmit) {
                    tooltipLabel = nls.localize('qaap/composer/sendDisabledNoProject', 'Open or clone a project to send');
                } else if (!has && agentNotInstalled) {
                    tooltipLabel = nls.localize('qaap/composer/sendDisabledNotInstalled', 'Install {0} or choose another model to send', agentLabel);
                } else if (!has && agentDisconnected) {
                    tooltipLabel = nls.localize('qaap/composer/sendDisabledNotConnected', 'Sign in to {0} or choose another model to send', agentLabel);
                } else if (!has) {
                    tooltipLabel = nls.localize('qaap/composer/sendDisabledEmpty', 'Type a message to send');
                }
                sendBtn.disabled = disabled;
                sendBtn.title = tooltipLabel;
                sendBtn.setAttribute('aria-label', accessibleLabel);
                if (disabled && tooltipLabel !== accessibleLabel) {
                    sendBtn.setAttribute('aria-description', tooltipLabel);
                } else {
                    sendBtn.removeAttribute('aria-description');
                }
                if (lastSendIcon !== nextIcon) {
                    sendBtn.replaceChildren(sendInFlight ? createSendInFlightSpinner(sendBtn.ownerDocument) : createStickyComposerSendIcon());
                    lastSendIcon = nextIcon;
                }
            }
            improveBtn.disabled = !has && !improving;
            improveBtn.classList.toggle('theia-mod-has-text', has);
            if (improving) {
                improveBtn.title = cancelImproveLabel;
                improveBtn.setAttribute('aria-label', cancelImproveLabel);
            } else {
                improveBtn.title = improveLabel;
                improveBtn.setAttribute('aria-label', improveLabel);
            }
            promptSuggestion?.sync();
        };
        // First: the controls depend on what still goes with the message.
        modelLabelListeners.add(input, attachComposerInlineContext({ input, getContext: options.getContext, setDraft: options.setDraft }));
        input.addEventListener('input', () => {
            options.setDraft(input.value);
            options.afterInputChange?.();
            updateSend();
        });
        updateSend();
        options.onSendControlMounted?.(updateSend);
        this.draftInputs.set(column, input);

        bindStickyComposerControlClick(improveBtn, ev => {
            ev.preventDefault();
            ev.stopPropagation();
            if (!options.onImprovePrompt) {
                return;
            }
            const has = input.value.trim().length > 0;
            if (!has && !improveBtn.classList.contains('theia-mod-busy')) {
                return;
            }
            options.onImprovePrompt({
                input,
                improveBtn,
                getPrompt: () => QaapComposerInlineTokens.toSentDraft(input.value).text,
                setDraft: value => {
                    options.setDraft(value);
                },
                refreshControls: updateSend,
            });
        });

        const inputEditor = document.createElement('div');
        inputEditor.className = 'theia-mobile-projects-sticky-composer-input-editor';
        inputEditor.append(input);
        const syntaxHighlight = options.getSkillNames || options.getSlashMenuSections || options.getMentionOptions || options.getVariableOptions
            ? attachStickyComposerSyntaxHighlight({
                inputEditor,
                input,
                getSkillNames: options.getSkillNames,
                getSlashCommandNames: () => options.getSlashMenuSections?.()
                    .flatMap(section => section.entries
                        .filter(entry => entry.kind !== 'skill')
                        .map(entry => entry.label)) ?? [],
                getAgentIds: options.getMentionAgentIds,
                getFileNames: () => options.getContext().flatMap(entry => composerEntryFileName(entry) ?? []),
                getPlugins: () => options.getContext().flatMap(entry => entry.plugin ?? []),
                getMcpNames: () => options.getContext().flatMap(entry => entry.mcp?.name ?? []),
                createPluginIcon: iconUrl => getQaapPluginsMarketplaceEntry()?.createPluginIcon?.(iconUrl, 'theia-mod-token-plugin-image')
                    ?? Object.assign(document.createElement('span'), { className: 'codicon codicon-extensions' }),
                createMcpIcon: name => createQaapMcpMark(resolveQaapMcpIconId({ name, url: options.getContext().find(entry => entry.mcp?.name === name)?.mcp?.url }), name),
                getPullRequestState: options.getPullRequestState,
            })
            : undefined;
        if (syntaxHighlight && options.subscribeTokenOptionsChanged) {
            // A draft restored before the pull requests loaded gets their colours when they arrive.
            const subscription = options.subscribeTokenOptionsChanged(() => syntaxHighlight.refresh());
            modelLabelListeners.add(input, Disposable.create(() => subscription.dispose()));
        }

        if (options.getPromptSuggestion) {
            const getPromptSuggestion = options.getPromptSuggestion;
            promptSuggestion = attachQaapComposerPromptSuggestion({
                input,
                hintHost: inputEditor,
                getSource: getPromptSuggestion,
                isAvailable: () => options.canSubmit && !(options.isAgentWorking?.() ?? false),
                insert: text => {
                    // Exactly what typing does: the input listeners update the draft, highlight, height and Send.
                    input.value = text;
                    input.dispatchEvent(new (input.ownerDocument.defaultView ?? window).Event('input', { bubbles: true }));
                },
            });
            const subscription = options.subscribePromptSuggestion?.(() => promptSuggestion?.sync());
            if (subscription) {
                modelLabelListeners.add(input, subscription);
            }
        }

        // Fades go on the editor wrapper so they also mask the highlight mirror; the textarea scrolls.
        const composerEdgeFades = attachStickyComposerInputEdgeFades(input);

        if (options.getMentionOptions || options.getVariableOptions || options.getSkillOptions || options.getSlashMenuSections) {
            // Its window / visualViewport listeners were never removed (the handle was dropped), so every
            // composer render stayed reachable from the window. Release them once the input leaves the DOM.
            const mentionUi = attachStickyComposerMentionUi({
                inputWrap: inputPanel,
                input,
                getMentionOptions: options.getMentionOptions ?? (() => []),
                getVariableOptions: options.getVariableOptions,
                getSkillOptions: options.getSkillOptions,
                getSlashMenuSections: options.getSlashMenuSections,
                onSlashAction: options.onSlashAction,
                getInstalledMcpServerSlugs: options.getInstalledMcpServerSlugs,
                onInstallMcpPlugin: options.onInstallMcpPlugin,
                onRemoveMcpServer: options.onRemoveMcpServer,
                onBrowseMcpMarketplace: options.onBrowseMcpMarketplace,
                onDraftChange: value => {
                    options.setDraft(value);
                    syntaxHighlight?.refresh();
                    updateSend();
                },
                afterInputChange: options.afterInputChange,
                mentionButtonTitle: nls.localize('qaap/mobileProjects/stickyComposerMention', 'Mention agent (@)'),
                attachScrollFades: scroller => attachQaapScrollEdgeFades(scroller),
                variableButtonTitle: nls.localize('qaap/mobileProjects/stickyComposerPullRequest', 'Reference a pull request (#)'),
                subscribeOptionsChanged: options.subscribeTokenOptionsChanged,
                isMentionLoading: options.isMentionLoading,
                onOpenPullRequest: options.onOpenPullRequest,
            });
            modelLabelListeners.add(input, Disposable.create(() => mentionUi.dispose()));
        }

        let submitInFlight = false;
        let lastSubmitAt = 0;
        let lastSubmitDraft = '';
        const submitCooldownMs = 600;
        const dispatchSubmit = (handler = options.onSubmit): void => {
            const draft = input.value.trim();
            const now = Date.now();
            if (!draft || !options.canSubmit || (options.isSubmitBlocked?.() ?? false) || (options.hasPendingAttachments?.() ?? false)) {
                if (!submitInFlight) {
                    options.onSubmitBlocked?.();
                }
                return;
            }
            if (submitInFlight || (draft === lastSubmitDraft && now - lastSubmitAt < submitCooldownMs)) {
                return;
            }
            const models = draft.includes('@') ? options.getMentionOptions?.().flatMap(option => option.model && option.mention ? [option.mention] : []) ?? [] : [];
            const sent = QaapComposerInlineTokens.toSentDraft(QaapComposerInlineTokens.withTypedMentions(draft, models), new Set(options.getMentionAgentIds?.()));
            const accept = (): void => {
                submitInFlight = true;
                promptSuggestion?.noteSubmit();
                lastSubmitAt = now;
                stopClickGuard.noteSend(now);
                lastSubmitDraft = draft;
                recordStickyComposerPromptSubmission(input, draft);
                if (syntaxHighlight) {
                    syntaxHighlight.syncInputValue('');
                } else {
                    input.value = '';
                }
                options.setDraft('');
                updateSend();
            };
            try {
                if (handler) {
                    accept();
                    handler(sent.text, sent);
                } else {
                    options.onSubmitWithValidation?.(sent.text, sent, accept);
                }
            } finally {
                if (submitInFlight) {
                    window.setTimeout(() => {
                        submitInFlight = false;
                    }, submitCooldownMs);
                }
            }
        };
        const submit = (): void => dispatchSubmit();
        input.addEventListener('keydown', ev => {
            if (promptSuggestion?.handleKeydown(ev)) {
                return;
            }
            if (handleStickyComposerPromptHistoryKeydown(input, ev, {
                setDraft: value => { options.setDraft(value); },
                afterInputChange: options.afterInputChange,
            })) {
                updateSend();
                return;
            }
            if (ev.key !== 'Enter' || ev.defaultPrevented) {
                return;
            }
            const override = resolveComposerEnterDeliveryOverride(ev);
            if (override === 'parallel') {
                ev.preventDefault();
                dispatchSubmit(options.onSubmitParallel);
                return;
            }
            if (override === 'interrupt') {
                ev.preventDefault();
                dispatchSubmit(options.onSubmitInterrupt);
                return;
            }
            // Shift+Enter → native newline. Alt+Enter handled above as parallel.
            if (!ev.shiftKey && !ev.altKey && !(ev.metaKey || ev.ctrlKey)) {
                ev.preventDefault();
                submit();
            }
        });
        bindStickyComposerControlClick(steerBtn, ev => {
            ev.preventDefault();
            ev.stopPropagation();
            if (!options.onSubmitInterrupt) {
                return;
            }
            dispatchSubmit(options.onSubmitInterrupt);
        });
        bindStickyComposerControlClick(sendBtn, ev => {
            ev.preventDefault();
            ev.stopPropagation();
            const working = options.isAgentWorking?.() ?? false;
            if (working && !hasComposerContent()) {
                // A quick second tap after Send (or right as the button turns into Stop) must not cancel the turn.
                if (stopClickGuard.allowsStop()) {
                    options.onStop?.();
                }
                return;
            }
            submit();
        }, { tolerateLayoutShift: true });

        const inputActions = document.createElement('div');
        inputActions.className = 'theia-mobile-projects-sticky-composer-input-actions';
        inputActions.append(expandBtn);
        inputActions.append(steerBtn);
        inputActions.append(sendBtn);

        const inputBody = document.createElement('div');
        inputBody.className = 'theia-mobile-projects-sticky-composer-input-body';

        const controlsRow = document.createElement('div');
        controlsRow.className = 'theia-mobile-projects-sticky-composer-controls-row';

        const controlsLeft = document.createElement('div');
        controlsLeft.className = 'theia-mobile-projects-sticky-composer-controls-left';

        const controlsRight = document.createElement('div');
        controlsRight.className = 'theia-mobile-projects-sticky-composer-controls-right';

        inputBody.append(inputEditor);
        // The model pill sits right of the attach button, as in T3 Code; the actions stay on the right.
        controlsLeft.append(attachBtn, agentBtn);
        if (!options.agentLocked) {
            bindStickyComposerControlClick(agentBtn, ev => {
                this.openComposerControlSheet(ev, input, () => options.onOpenAgentSheet(agentBtn));
            });
        }
        controlsRight.append(inputActions);
        controlsRow.append(controlsLeft, controlsRight);
        const borderBeamBloom = document.createElement('div');
        borderBeamBloom.className = 'qaap-border-beam-bloom';
        borderBeamBloom.setAttribute('aria-hidden', 'true');
        inputPanel.append(inputBody, runPermissions, controlsRow, borderBeamBloom);
        stage.append(inputPanel);

        /** A file taken off the message takes its name out of the text. */
        const removeFileMentions = (entries: readonly StickyComposerContextEntry[]): void => {
            const value = entries.reduce((draft, entry) => {
                const fileName = composerEntryFileName(entry);
                return fileName ? QaapComposerInlineTokens.removeFile(draft, fileName) : draft;
            }, input.value);
            if (value !== input.value) {
                writeComposerInput(input, value, value.length);
            }
        };

        const card = document.createElement('div');
        card.className = 'theia-mobile-projects-sticky-composer-card theia-mod-codex';
        if (options.changesPill) {
            wrap.append(options.changesPill);
        }
        if (hasAttachments) {
            card.classList.add('theia-mod-has-context');
            card.append(renderStickyComposerContextStrip({
                items: contextItems,
                formatChip: options.formatContextChip,
                onRemoveItem: index => {
                    removeFileMentions(options.getContext().slice(index, index + 1));
                    options.removeContextItem(index);
                },
                resolveAttachmentPreview: this.host.resolveAttachmentPreview,
            }));
        }
        card.append(stage);
        // Bloom layer for the card-level border beam. CSS shows it via :has() when the card has
        // context and the input-panel inside it is in agent-working state.
        const cardBeamBloom = document.createElement('div');
        cardBeamBloom.className = 'qaap-border-beam-bloom qaap-card-beam-bloom';
        cardBeamBloom.setAttribute('aria-hidden', 'true');
        card.append(cardBeamBloom);
        this.installCodexComposerExpandBehavior(card, stage, inputBody, input);
        this.installTextareaAutoGrow(input, inputPanel, expandBtn, expandIcon, expandLabel, () => composerEdgeFades.update());
        if (options.onDropFiles) {
            this.installComposerDropZone(card, inputPanel, input, options.onDropFiles);
            this.installComposerPasteHandler(inputPanel, input, options.onDropFiles, options.isAutoConvertLongPasteEnabled);
        }
        wrap.append(card);
        const chooseModel: ComposerAgentNoticeAction = {
            label: nls.localize('qaap/composer/harnessHintChooseModel', 'Choose another model'),
            run: ev => this.openComposerControlSheet(ev, input, () => options.onOpenAgentSheet(agentBtn)),
        };
        const runHere = (run: () => void) => (ev: Event): void => {
            ev.preventDefault();
            ev.stopPropagation();
            run();
        };
        if (agentNotInstalled || agentDisconnected) {
            const connect: ComposerAgentNoticeAction = {
                label: agentNotInstalled ? nls.localizeByDefault('Install {0}', agentLabel) : nls.localizeByDefault('Sign in'),
                run: runHere(() => options.onConnectAgent?.(agentId)),
            };
            wrap.insertBefore(createComposerAgentNotice({
                icon: 'debug-disconnect',
                text: agentNotInstalled
                    ? nls.localize('qaap/composer/harnessHintNotInstalled', '{0} is not installed.', agentLabel)
                    : nls.localize('qaap/composer/harnessHintNotConnected', '{0} is not connected.', agentLabel),
                actions: options.onConnectAgent ? [connect, chooseModel] : [chooseModel],
                bindClick: bindStickyComposerControlClick,
            }), card);
        } else if (quotaPause && !isQuotaNoticeDismissed(agentId, quotaPause.until)) {
            const { until, alternative } = quotaPause;
            const notice = createComposerAgentNotice({
                icon: 'dashboard',
                text: formatQuotaNotice(until),
                actions: [alternative && options.onUseAgent ? {
                    label: nls.localize('qaap/composer/harnessHintUseAgent', 'Use {0}', alternative.label),
                    run: runHere(() => options.onUseAgent?.(alternative.agentId)),
                } : chooseModel],
                bindClick: bindStickyComposerControlClick,
                onDismiss: () => dismissQuotaNotice(agentId, until),
            });
            startQuotaNoticeCountdown(notice, until);
            wrap.insertBefore(notice, card);
        }
        column.append(wrap);
        return column;
    }

    /** Blur textarea before opening a bottom sheet so tray state and hit targets stay consistent. */
    protected openComposerControlSheet(ev: Event, input: HTMLTextAreaElement, open: () => void): void {
        ev.preventDefault();
        ev.stopPropagation();
        if (document.activeElement === input) {
            input.blur();
        }
        open();
    }

    /**
     * Codex lip: the input panel (textarea + controls) stays fixed. Only the context tray slides
     * behind the panel on focus; blur brings the tray back.
     */
    protected installCodexComposerExpandBehavior(
        card: HTMLElement,
        _stage: HTMLElement,
        inputBody: HTMLElement,
        input: HTMLTextAreaElement,
    ): void {
        const syncExpanded = (): void => {
            card.classList.toggle('theia-mod-input-expanded', document.activeElement === input);
        };

        const expandFromTextarea = (): void => {
            card.classList.add('theia-mod-input-expanded');
        };

        input.addEventListener('focus', expandFromTextarea);
        input.addEventListener('click', expandFromTextarea);
        input.addEventListener('blur', () => {
            window.requestAnimationFrame(syncExpanded);
        });
        inputBody.addEventListener('click', () => {
            if (document.activeElement !== input) {
                input.focus();
            }
            expandFromTextarea();
        });
    }

    /**
     * Grow the prompt textarea up to five lines and expose a smooth expand/collapse
     * control for longer prompts.
     *
     * The composer is rebuilt often (every remount creates a fresh textarea), so the
     * window `resize` listener detaches itself as soon as it fires for a textarea that
     * is no longer in the document, and re-attaches on the next `focus`/`input` if the
     * same textarea is mounted again. The returned disposable tears everything down
     * explicitly for callers that own the composer lifecycle.
     */
    protected installTextareaAutoGrow(
        input: HTMLTextAreaElement,
        inputPanel: HTMLElement,
        expandBtn: HTMLButtonElement,
        expandIcon: HTMLSpanElement,
        expandLabel: HTMLSpanElement,
        onResize?: () => void,
    ): Disposable {
        const COLLAPSED_LINE_COUNT = 5;
        const MIN_HEIGHT = 24;
        const MAX_EXPANDED_HEIGHT = 360;
        let expanded = false;

        const resolveLineHeight = (): number => {
            const lineHeight = Number.parseFloat(window.getComputedStyle(input).lineHeight);
            return Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 15 * 1.45;
        };

        const updateExpandButton = (hasOverflow: boolean): void => {
            const expandText = expanded
                ? nls.localize('qaap/mobileProjects/stickyComposerCollapsePrompt', 'Collapse')
                : nls.localize('qaap/mobileProjects/stickyComposerExpandPrompt', 'Expand');
            const actionText = expanded
                ? nls.localize('qaap/mobileProjects/stickyComposerCollapsePromptAria', 'Collapse prompt')
                : nls.localize('qaap/mobileProjects/stickyComposerExpandPromptAria', 'Expand prompt');
            expandBtn.hidden = !hasOverflow;
            expandBtn.title = actionText;
            expandBtn.setAttribute('aria-label', actionText);
            expandBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            expandIcon.className = `codicon ${expanded ? 'codicon-chevron-up' : 'codicon-chevron-down'}`;
            expandLabel.textContent = expandText;
        };

        // The composer is built before it is attached, and a detached textarea measures scrollHeight 0.
        // A draft set at build time (quick actions, restored drafts) then stayed one line tall until the
        // user typed, so the measurement is retried once the textarea is in the document.
        let detachedResizeFrame = false;
        const scheduleConnectedResize = (): void => {
            if (detachedResizeFrame) {
                return;
            }
            const view = input.ownerDocument.defaultView;
            if (typeof view?.requestAnimationFrame !== 'function') {
                return;
            }
            detachedResizeFrame = true;
            view.requestAnimationFrame(() => {
                detachedResizeFrame = false;
                if (input.isConnected) {
                    resize();
                }
            });
        };

        const resize = (): void => {
            if (!input.isConnected) {
                scheduleConnectedResize();
            }
            const collapsedMaxHeight = resolveLineHeight() * COLLAPSED_LINE_COUNT;
            const expandedMaxHeight = Math.min(
                MAX_EXPANDED_HEIGHT,
                Math.max(collapsedMaxHeight, Math.floor(window.innerHeight * 0.46)),
            );
            const maxHeight = expanded ? expandedMaxHeight : collapsedMaxHeight;
            // Reset to a small height so scrollHeight measures the actual content
            // height (not the previously expanded height).
            input.style.height = 'auto';
            input.style.maxHeight = `${maxHeight}px`;
            const contentHeight = input.scrollHeight;
            const next = Math.min(Math.max(contentHeight, MIN_HEIGHT), maxHeight);
            input.style.height = `${next}px`;
            input.style.overflowY = contentHeight > maxHeight ? 'auto' : 'hidden';
            onResize?.();
            const hasOverflow = contentHeight > collapsedMaxHeight + 1;
            if (!hasOverflow && expanded) {
                expanded = false;
                inputPanel.classList.remove('theia-mod-composer-input-expanded');
                window.requestAnimationFrame(resize);
                return;
            }
            updateExpandButton(hasOverflow);
        };

        expandBtn.addEventListener('click', ev => {
            ev.preventDefault();
            ev.stopPropagation();
            expanded = !expanded;
            inputPanel.classList.toggle('theia-mod-composer-input-expanded', expanded);
            input.focus();
            resize();
        });

        let windowResizeAttached = false;
        const detachWindowResize = (): void => {
            if (windowResizeAttached) {
                windowResizeAttached = false;
                window.removeEventListener('resize', onWindowResize);
            }
        };
        const onWindowResize = (): void => {
            if (!input.isConnected) {
                // Stale composer (remounted): drop the window listener so it no longer
                // pins the detached DOM tree.
                detachWindowResize();
                return;
            }
            resize();
        };
        const attachWindowResize = (): void => {
            if (!windowResizeAttached) {
                windowResizeAttached = true;
                window.addEventListener('resize', onWindowResize, { passive: true });
            }
        };

        input.addEventListener('input', resize);
        input.addEventListener('input', attachWindowResize);
        input.addEventListener('focus', attachWindowResize);
        attachWindowResize();
        // Handle programmatic value changes (prompt history, slash commands, etc.)
        // The observer is owned by the textarea, so it is collected with it once detached.
        const valueObserver = new MutationObserver(resize);
        valueObserver.observe(input, {
            attributes: true,
            attributeFilter: ['value'],
        });
        // Initial sizing for any pre-existing draft content.
        resize();
        return Disposable.create(() => {
            detachWindowResize();
            valueObserver.disconnect();
            input.removeEventListener('input', resize);
            input.removeEventListener('input', attachWindowResize);
            input.removeEventListener('focus', attachWindowResize);
        });
    }

    /**
     * Unified drag-and-drop on the entire composer card. Handles BOTH file drops
     * and text drops in a single set of listeners.
     *
     * - Files: optimistic chips + shimmer + absorption animation.
     * - Text (no files): inserted directly into the textarea at the cursor position
     *   (or appended to the end if the textarea isn't focused). The text is NOT
     *   added as a context chip — it becomes part of the draft prompt.
     *
     * Listeners are installed on `card` AND `inputPanel` so drops work anywhere
     * on the composer (context strip, toolbar, input area). The textarea is
     * neutralized with preventDefault (no stopPropagation on drop) so events
     * bubble to the unified handler.
     */
    protected installComposerDropZone(
        card: HTMLElement,
        inputPanel: HTMLElement,
        input: HTMLTextAreaElement,
        onDropFiles: (files: File[], uploadTargetDir?: import('@theia/core').URI) => void,
    ): void {
        let dragCounter = 0;
        let dropHandled = false;
        const originalPlaceholder = input.placeholder;
        const dropFilesPlaceholder = nls.localize(
            'qaap/mobileProjects/stickyComposerDropFiles',
            'Drop files to attach',
        );
        const dropTextPlaceholder = nls.localize(
            'qaap/mobileProjects/stickyComposerDropText',
            'Drop to add to message',
        );

        const hasFiles = (ev: DragEvent): boolean => {
            const types = ev.dataTransfer?.types;
            return !!types && Array.from(types).includes('Files');
        };

        const hasText = (ev: DragEvent): boolean => {
            const types = ev.dataTransfer?.types;
            return !!types && Array.from(types).includes('text/plain');
        };

        const isRelevantDrag = (ev: DragEvent): boolean => hasFiles(ev) || hasText(ev);

        const onDragEnter = (ev: DragEvent): void => {
            if (!isRelevantDrag(ev)) {
                return;
            }
            ev.preventDefault();
            ev.stopPropagation();
            dragCounter++;
            card.classList.add('theia-mod-drag-over');
            input.placeholder = hasFiles(ev) ? dropFilesPlaceholder : dropTextPlaceholder;
        };

        const onDragOver = (ev: DragEvent): void => {
            if (!isRelevantDrag(ev) || !ev.dataTransfer) {
                return;
            }
            ev.preventDefault();
            ev.stopPropagation();
            ev.dataTransfer.dropEffect = 'copy';
        };

        const onDragLeave = (ev: DragEvent): void => {
            if (!isRelevantDrag(ev)) {
                return;
            }
            ev.preventDefault();
            ev.stopPropagation();
            dragCounter = Math.max(0, dragCounter - 1);
            if (dragCounter === 0) {
                card.classList.remove('theia-mod-drag-over');
                input.placeholder = originalPlaceholder;
            }
        };

        const onDrop = (ev: DragEvent): void => {
            if (!isRelevantDrag(ev)) {
                return;
            }
            ev.preventDefault();
            ev.stopPropagation();
            if (dropHandled) {
                return;
            }

            // Files take priority over text.
            if (ev.dataTransfer?.files && ev.dataTransfer.files.length > 0) {
                dropHandled = true;
                dragCounter = 0;
                card.classList.remove('theia-mod-drag-over');
                input.placeholder = originalPlaceholder;
                const files = Array.from(ev.dataTransfer.files);
                inputPanel.classList.add('theia-mod-drop-loading');
                onDropFiles(files);
                this.playFileAbsorptionAnimation(card, ev.clientX, ev.clientY, files.length);
                window.setTimeout(() => {
                    inputPanel.classList.remove('theia-mod-drop-loading');
                    dropHandled = false;
                }, 950);
                return;
            }

            // Text drop — insert into the textarea as draft text (optimistic, instant).
            const text = ev.dataTransfer?.getData('text/plain')?.trim();
            if (text) {
                dragCounter = 0;
                card.classList.remove('theia-mod-drag-over');
                input.placeholder = originalPlaceholder;
                // Insert at cursor position if focused, otherwise append.
                const start = input.selectionStart;
                const end = input.selectionEnd;
                const focused = document.activeElement === input;
                if (focused && start !== null && end !== null) {
                    input.value = input.value.slice(0, start) + text + input.value.slice(end);
                    const newPos = start + text.length;
                    input.setSelectionRange(newPos, newPos);
                } else {
                    const prefix = input.value && !input.value.endsWith(' ') ? ' ' : '';
                    input.value = input.value + prefix + text;
                    const newPos = input.value.length;
                    input.setSelectionRange(newPos, newPos);
                    input.focus();
                }
                input.dispatchEvent(new Event('input', { bubbles: true }));
            }
        };

        // Install on card — the entire composer is the drop target.
        card.addEventListener('dragenter', onDragEnter);
        card.addEventListener('dragover', onDragOver);
        card.addEventListener('dragleave', onDragLeave);
        card.addEventListener('drop', onDrop);

        // inputPanel also handles dragover + drop — the textarea's default behavior
        // can swallow dragover in real browsers.
        inputPanel.addEventListener('dragover', onDragOver);
        inputPanel.addEventListener('drop', onDrop);

        // Neutralize the textarea's default drag-and-drop behavior (inserting text /
        // opening files). preventDefault on dragenter/dragover + stopPropagation is
        // needed to prevent the document-level handler from overriding dropEffect.
        // On drop, ONLY preventDefault — NO stopPropagation — so the event bubbles
        // to inputPanel/card where the unified onDrop handler processes it.
        input.addEventListener('dragenter', ev => {
            if (isRelevantDrag(ev)) {
                ev.preventDefault();
                ev.stopPropagation();
            }
        });
        input.addEventListener('dragover', ev => {
            if (isRelevantDrag(ev) && ev.dataTransfer) {
                ev.preventDefault();
                ev.stopPropagation();
                ev.dataTransfer.dropEffect = 'copy';
            }
        });
        input.addEventListener('drop', ev => {
            if (isRelevantDrag(ev)) {
                ev.preventDefault();
                // NO stopPropagation — let the event bubble to inputPanel/card
                // where onDrop processes files and text.
            }
        });
    }

    /**
     * Paste handler for the composer textarea. When the user pastes image or file
     * content from the clipboard (e.g. screenshot via Cmd+V, or a copied file),
     * the files are extracted from `clipboardData.items` and forwarded to the same
     * `onDropFiles` callback used by drag-and-drop — reusing the optimistic chip
     * + shimmer UX. Text-only pastes fall through to the textarea's default behavior.
     *
     * Native keyboard shortcuts (Cmd+V / Ctrl+V) work because `QaapKeybindingRegistry`
     * bypasses the Theia keybinding system for native editing shortcuts in Work Hub
     * mode, so `preventDefault()` is never called on the keydown event and the
     * browser fires the `paste` event normally.
     */
    protected installComposerPasteHandler(
        inputPanel: HTMLElement,
        input: HTMLTextAreaElement,
        onDropFiles: (files: File[], uploadTargetDir?: import('@theia/core').URI) => void,
        isAutoConvertLongPasteEnabled?: () => boolean,
    ): void {
        input.addEventListener('paste', ev => {
            const clipboard = ev.clipboardData;
            if (!clipboard || clipboard.items.length === 0) {
                return;
            }
            const files: File[] = [];
            for (let i = 0; i < clipboard.items.length; i++) {
                const item = clipboard.items[i];
                if (item.kind === 'file') {
                    const file = item.getAsFile();
                    if (file) {
                        files.push(file);
                    }
                }
            }
            if (files.length === 0) {
                // Plain text only: a long paste becomes a text attachment (when the option is on), a short one is typed in.
                const text = clipboard.getData('text/plain');
                if (!shouldConvertPastedTextToAttachment(text, isAutoConvertLongPasteEnabled?.() ?? false)) {
                    return;
                }
                files.push(createPastedTextFile(text));
            }
            // Prevent the textarea from inserting the file name or image as text.
            ev.preventDefault();
            inputPanel.classList.add('theia-mod-drop-loading');
            onDropFiles(files);
            // Animate from the center of the textarea (paste has no cursor position).
            const rect = input.getBoundingClientRect();
            this.playFileAbsorptionAnimation(inputPanel, rect.left + rect.width / 2, rect.top + rect.height / 2, files.length);
            window.setTimeout(() => inputPanel.classList.remove('theia-mod-drop-loading'), 900);
        });
    }

    /**
     * "Absorption" animation: a ghost pill flies from the drop/paste origin to
     * the attachment carousel (or the input panel if no carousel exists yet),
     * then the target bounces to signal the file was absorbed.
     *
     * The ghost is a small rounded element with a file icon and a count badge.
     * It uses the Web Animations API (`element.animate()`) so no CSS keyframes
     * are needed — the animation is self-contained and cleaned up automatically.
     */
    protected playFileAbsorptionAnimation(
        card: HTMLElement,
        originX: number,
        originY: number,
        fileCount: number,
    ): void {
        // Find the attachment carousel or fall back to the input panel.
        const target = card.querySelector<HTMLElement>(
            '.theia-mobile-projects-sticky-composer-context-images'
        ) ?? card.querySelector<HTMLElement>(
            '.theia-mobile-projects-sticky-composer-input-wrap'
        );
        if (!target) {
            return;
        }
        const targetRect = target.getBoundingClientRect();
        const destX = targetRect.left + targetRect.width / 2;
        const destY = targetRect.top + targetRect.height / 2;

        // Build the ghost element.
        const ghost = document.createElement('div');
        ghost.className = 'qaap-composer-absorption-ghost';
        ghost.setAttribute('aria-hidden', 'true');
        const icon = document.createElement('span');
        icon.className = 'codicon codicon-file-add';
        icon.setAttribute('aria-hidden', 'true');
        ghost.append(icon);
        if (fileCount > 1) {
            const badge = document.createElement('span');
            badge.className = 'qaap-composer-absorption-ghost-badge';
            badge.textContent = String(fileCount);
            ghost.append(badge);
        }
        document.body.append(ghost);

        // Position the ghost at the origin (fixed positioning, viewport coords).
        const ghostSize = 36;
        ghost.style.position = 'fixed';
        ghost.style.left = `${originX - ghostSize / 2}px`;
        ghost.style.top = `${originY - ghostSize / 2}px`;
        ghost.style.width = `${ghostSize}px`;
        ghost.style.height = `${ghostSize}px`;
        ghost.style.zIndex = '9999';
        ghost.style.pointerEvents = 'none';

        const dx = destX - originX;
        const dy = destY - originY;

        // Fly the ghost to the target with a slight arc.
        const flyAnim = ghost.animate(
            [
                { transform: 'translate(0, 0) scale(1)', opacity: 1 },
                { transform: `translate(${dx * 0.5}px, ${dy * 0.5 - 40}px) scale(0.9)`, opacity: 0.9, offset: 0.5 },
                { transform: `translate(${dx}px, ${dy}px) scale(0.4)`, opacity: 0 },
            ],
            { duration: 600, easing: 'cubic-bezier(0.25, 0.46, 0.45, 0.94)' },
        );
        flyAnim.onfinish = () => {
            ghost.remove();
            // Bounce the target to signal absorption.
            target.classList.add('theia-mod-absorb-bounce');
            window.setTimeout(() => target.classList.remove('theia-mod-absorb-bounce'), 500);
        };
    }
}

/** Lucide `pencil-sparkles` — improve-prompt glyph (`currentColor`). */
/** The Send glyph while a follow-up waits for the computer: the codicon spinner (stilled under reduced motion in CSS). */
function createSendInFlightSpinner(doc: Document): HTMLElement {
    const host = doc.createElement('span');
    host.className = 'theia-mobile-projects-sticky-composer-send-icon-spinner codicon codicon-loading codicon-modifier-spin';
    host.setAttribute('aria-hidden', 'true');
    return host;
}

function createStickyComposerImproveIcon(): HTMLElement {
    const host = document.createElement('span');
    host.className = 'theia-mobile-projects-sticky-composer-improve-icon';
    host.setAttribute('aria-hidden', 'true');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('focusable', 'false');
    const paths = [
        'M10 3H8',
        'm15.007 5.008 3.987 3.986',
        'M20 15v4',
        'M21.174 6.813a2.82 2.82 0 0 0-3.986-3.987L3.842 16.175a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z',
        'M22 17h-4',
        'M4 5v4',
        'M6 7H2',
        'M9 2v2',
    ];
    for (const d of paths) {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', d);
        svg.append(path);
    }
    host.append(svg);
    return host;
}
