import type { MobileProjectsTranscriptMessagesToolUiContext } from './mobile-projects-transcript-messages-tool-ui-context';
// Extracted from mobile-projects-transcript-messages-tool-ui.ts

import { nls } from '@theia/core/lib/common/nls';
import {
    extractAgentAuthLoginChallenge,
    matchQaapSignInGuardRefusal,
    type QaapAgentAuthLoginChallenge,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-auth-login';
import { QaapPlanLimit } from '@theia/qaap-adapters/lib/common/qaap-plan-limit';
import {
    detectAgentFailureKind,
    detectAgentFailureProviderLabel,
    extractAgentBillingFailure,
    extractAgentUsageLimitResetText,
    formatStoredAgentFailureMessage,
    isAgentBillingFailureKind,
    isAgentUsageLimitText,
    isPiSignInRejectedFailure,
    isProviderKeyFailureKind,
    isQaiqProviderKeyMissingFailure,
    localizeAgentFailureShortReason,
    localizeGenericAgentFailureMessage,
    localizePiSignInRejectedMessage,
    resolveAgentTurnFailureMessage,
    summarizeCollapsedAgentFailure,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-failure-message';
import type { QaapFallbackHarnessChoice } from '@theia/qaap-shared-core/lib/common/qaap-harness-handoff-fallback';
import { shouldOpenTranscriptToolDetails as shouldOpenTranscriptToolDetailsSegment } from '../common/qaap-agent-transcript-segments';
import { isTranscriptErrorOutput, isTranscriptTerminalOutputText } from '@theia/qaap-shared-core/lib/common/qaap-transcript-content-display';
import type { QaapAgentMessageDTO, QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import {
    isTranscriptWebSearchTool,
    resolveTranscriptWebSearchPayload,
} from '../common/qaap-transcript-web-search-core';
import { createTranscriptWebSearchCard } from './qaap-transcript-web-search-ui';
import {
    liveDelegationStatus,
    createTranscriptDelegationToolCard,
    listTranscriptDelegationCalls,
    openTranscriptDelegationChild,
} from './qaap-transcript-delegation-ui';
import { isTranscriptDelegationChildChipKind, resolveTranscriptDelegationToolKind } from '../common/qaap-transcript-delegation-core';

export function renderTranscriptRichContentExtracted(ctx: MobileProjectsTranscriptMessagesToolUiContext, host: HTMLElement,
        content: string,
        options?: { readonly streaming?: boolean; readonly defer?: boolean; readonly sync?: boolean },): void {
        const clean = ctx.contentUi.cleanTranscriptDisplayText(content).trim();
        if (isTranscriptTerminalOutputText(clean)) {
            if (options?.defer) {
                host.classList.add('theia-mod-deferred-terminal');
                host.textContent = clean.split('\n').slice(0, 3).join('\n');
                return;
            }
            host.replaceChildren(ctx.createTranscriptTextTerminalWindow(clean));
            return;
        }
        host.classList.add('theia-mod-markdown');
        if (options?.sync) {
            if (options.defer) {
                ctx.contentUi.renderTranscriptDeferredMarkdown(host, clean, options.streaming);
                return;
            }
            ctx.contentUi.renderTranscriptMarkdownImmediate(host, clean);
            return;
        }
        if (options?.streaming) {
            ctx.contentUi.renderTranscriptStreamingMarkdown(host, clean, { defer: options?.defer });
            return;
        }
        ctx.contentUi.renderTranscriptMarkdown(host, clean, { defer: options?.defer });
}

/** A failed turn this recent opens the sign-in by itself; older failures (a reopened conversation) only show the card. */
const AUTO_SIGN_IN_FRESH_TURN_MS = 2 * 60_000;

/** Turns whose sign-in already opened by itself: re-renders of the same card never open it again. */
const autoSignInOpenedTurns = new Set<string>();

function autoOpenSignInForFreshTurn(turn: { readonly key: string; readonly at: number }, open: () => void | Promise<void>): void {
    if (autoSignInOpenedTurns.has(turn.key) || Date.now() - turn.at > AUTO_SIGN_IN_FRESH_TURN_MS) {
        return;
    }
    autoSignInOpenedTurns.add(turn.key);
    // After the card is painted: the dialog opens over the transcript, not in the middle of its render.
    setTimeout(() => { void open(); }, 0);
}

export function createTranscriptAgentFailureDialogExtracted(ctx: MobileProjectsTranscriptMessagesToolUiContext, error: string,
        technicalContent?: string,
        options?: {
            readonly failedToolName?: string;
            readonly onRetry?: () => void | Promise<void>;
            /** Opens the auth URL in a new browser tab (TUI-equivalent hyperlink). */
            readonly onOpenAuthUrl?: (url: string) => void;
            /** Opens the transcript terminal and starts the agent CLI login flow. */
            readonly onOpenAgentSignIn?: () => void | Promise<void>;
            readonly agentLabel?: string;
            readonly agentId?: string;
            readonly onOpenAiFeaturesSettings?: () => void | Promise<void>;
            /** Opens the billing sheet; backs the Upgrade / Top up button on plan-limit failures. */
            readonly onOpenBilling?: () => void | Promise<void>;
            /** Opens the composer's model picker; backs "Change model" on usage-limit and model-unavailable failures. */
            readonly onChangeModel?: () => void;
            /** Ready alternate harness offered as a 1-click "Continue with <harness>" CTA on quota/model failures. */
            readonly fallbackHarness?: QaapFallbackHarnessChoice;
            /** Switches the composer and immediately retries the failed turn on `agentId` in the same conversation. */
            readonly onContinueWithFallbackHarness?: (agentId: string) => void | Promise<void>;
            /** "Continues by itself …" with its switch, for a turn ended by a usage limit. */
            readonly limitResumeRow?: HTMLElement;
            readonly agentMessage?: Pick<QaapAgentMessageDTO, 'role' | 'content' | 'error' | 'segments' | 'traceEvents'>;
            /**
             * The failed turn this card stands for. A turn that just failed for a missing sign-in opens the harness
             * sign-in dialog by itself, once per turn (the same dialog the composer opens); an older one only shows the card.
             */
            readonly autoSignInTurn?: { readonly key: string; readonly at: number };
        },): HTMLElement {
        const persisted = formatStoredAgentFailureMessage(error);
        const resolved = resolveAgentTurnFailureMessage(technicalContent, {
            state: 'failed',
            agentMessage: options?.agentMessage,
            agentId: options?.agentId,
        });
        const generic = localizeGenericAgentFailureMessage('failed');
        const authSample = [error, technicalContent].filter(Boolean).join('\n');
        const planLimit = QaapPlanLimit.parse(authSample);
        // The pre-spawn sign-in guard names the harness and the model ("Sign in to Codex to use gpt-5.5."): show that
        // concrete line instead of the generic sign-in copy. The Sign in card below stays the action.
        const guardRefusal = planLimit ? undefined : matchQaapSignInGuardRefusal(authSample);
        const failureKind = detectAgentFailureKind(authSample);
        // Pi signs in to its providers itself (`/login`, kept in `~/.pi/agent/auth.json`): a rejected provider key
        // means Pi's own sign-in expired or was revoked, so show the Sign-in card instead of "Settings → Harness".
        const isPiSignInRejected = !planLimit && !guardRefusal && isPiSignInRejectedFailure(options?.agentId, failureKind);
        const formatted = guardRefusal
            ? guardRefusal.message
            : planLimit
                ? QaapPlanLimit.describe(planLimit)
                : isPiSignInRejected
                    ? localizePiSignInRejectedMessage(detectAgentFailureProviderLabel(authSample))
                    : resolved && resolved !== generic
                        ? resolved
                        : (persisted || resolved || generic);
        // Legacy QAIQ turn refused before running (no provider key). Fixed by connecting a harness, not a key.
        const isQaiqKeyMissing = isQaiqProviderKeyMissingFailure(authSample);
        // A provider key was refused by a legacy turn: the fix is to connect a harness in Settings.
        const isProviderKeyFailure = !planLimit && !isQaiqKeyMissing && !isPiSignInRejected && isProviderKeyFailureKind(failureKind);
        // The harness's provider account is signed in but has no credits or has the model switched off: never a
        // Sign-in card. The provider's own top-up / model-access page (exact host only) backs the primary button.
        const billingFailure = !planLimit && !guardRefusal && isAgentBillingFailureKind(failureKind)
            ? (extractAgentBillingFailure(authSample) ?? { kind: failureKind })
            : undefined;
        const noSignIn = isProviderKeyFailure || isQaiqKeyMissing || !!billingFailure;
        const extractedChallenge = noSignIn
            ? undefined
            : extractAgentAuthLoginChallenge(authSample, { agentId: options?.agentId });
        const sessionChallenge = noSignIn ? undefined : extractedChallenge
            ?? (guardRefusal || failureKind === 'auth' || isPiSignInRejected ? { mode: 'session' as const } : undefined)
            ?? (/needs you to sign in|sign in required|open the sign-in/i.test(formatted)
                ? { mode: 'session' as const }
                : undefined);
        const authChallenge = isQaiqKeyMissing ? { mode: 'api_key' as const } : sessionChallenge;
        if (sessionChallenge && !isQaiqKeyMissing && options?.onOpenAgentSignIn && options.autoSignInTurn) {
            autoOpenSignInForFreshTurn(options.autoSignInTurn, options.onOpenAgentSignIn);
        }
        const isQuotaFailure = !authChallenge && !planLimit && !isProviderKeyFailure && (failureKind === 'quota' || failureKind === 'rate_limit');
        const isCliMissing = !authChallenge && failureKind === 'cli_missing';
        // The provider refused this request (its own error): not the key, not sign-in, not the model's name.
        const isProviderRejected = !authChallenge && !planLimit && failureKind === 'provider_rejected';
        const details = document.createElement('details');
        details.className = 'theia-mobile-agent-shell-window theia-mod-failed theia-mod-turn-failure';
        if (authChallenge) {
            details.classList.add('theia-mod-auth-login');
        }
        if (isQuotaFailure) {
            details.classList.add('theia-mod-quota-limit');
        }
        if (isCliMissing) {
            details.classList.add('theia-mod-cli-missing');
        }
        if (isProviderRejected) {
            details.classList.add('theia-mod-provider-rejected');
        }
        if (isProviderKeyFailure) {
            details.classList.add('theia-mod-provider-key');
        }
        if (billingFailure) {
            details.classList.add('theia-mod-quota-limit', 'theia-mod-provider-billing');
        }
        if (planLimit) {
            details.classList.add('theia-mod-quota-limit', 'theia-mod-plan-limit');
        }
        // Keep ordinary failures compact so a noisy backend error does not
        // dominate the transcript. Authentication, quota, and missing-CLI
        // failures expose their next-step guidance immediately.
        details.open = !!authChallenge || isQuotaFailure || isCliMissing || isProviderKeyFailure || isProviderRejected || !!planLimit || !!billingFailure;

        const summary = document.createElement('summary');
        summary.className = 'theia-mobile-agent-shell-head';
        summary.setAttribute('aria-label', nls.localize('qaap/mobileProjects/showFailureDetails', 'Show details'));
        const chevron = document.createElement('span');
        chevron.className = 'theia-mobile-agent-shell-chevron codicon codicon-chevron-right';
        chevron.setAttribute('aria-hidden', 'true');
        const iconWrap = document.createElement('span');
        iconWrap.className = 'theia-mobile-agent-shell-icon-wrap';
        const icon = document.createElement('span');
        icon.className = `theia-mobile-agent-shell-icon codicon ${authChallenge || isProviderKeyFailure ? 'codicon-key' : billingFailure ? 'codicon-credit-card' : isCliMissing ? 'codicon-desktop-download' : 'codicon-warning'}`;
        icon.setAttribute('aria-hidden', 'true');
        iconWrap.append(icon);
        const titleWrap = document.createElement('span');
        titleWrap.className = 'theia-mobile-agent-turn-failure-title-wrap';
        const label = document.createElement('span');
        label.className = 'theia-mobile-agent-shell-title';
        const authTitle = isQaiqKeyMissing
            ? nls.localize('qaap/agentFailure/reasonHarnessNotConnected', 'Connect a harness')
            : nls.localize('qaap/mobileProjects/transcriptSignInRequired', 'Sign in required');
        label.textContent = authChallenge
            ? authTitle
            : isProviderKeyFailure
              ? (localizeAgentFailureShortReason(formatted) ?? nls.localize('qaap/agentFailure/reasonProviderKey', 'Provider key rejected'))
              : billingFailure
                ? (localizeAgentFailureShortReason(formatted) ?? nls.localize('qaap/agentFailure/reasonCreditsExhausted', 'No credits left'))
              : isProviderRejected
                ? nls.localize('qaap/mobileProjects/transcriptProviderRejected', 'The model\'s provider rejected the request')
              : planLimit
              ? nls.localize('qaap/mobileProjects/transcriptPlanLimitReached', 'Plan limit reached')
              : isQuotaFailure
                ? (localizeAgentFailureShortReason(authSample, { agentLabel: options?.agentLabel })
                    ?? nls.localize('qaap/mobileProjects/transcriptQuotaReached', 'Quota reached'))
                : isCliMissing
                    ? nls.localize('qaap/mobileProjects/transcriptAgentCliMissing', 'Agent CLI missing')
                    : nls.localize('qaap/mobileProjects/transcriptTurnFailed', 'Task failed');
        titleWrap.append(label);
        const failedToolName = options?.failedToolName?.trim();
        if (failedToolName) {
            const toolLine = document.createElement('span');
            toolLine.className = 'theia-mobile-agent-turn-failure-tool';
            toolLine.textContent = failedToolName;
            titleWrap.append(toolLine);
        }
        // The hint in the body already says what happened; the collapsed line would repeat the raw body.
        if (!authChallenge && !isQuotaFailure && !isCliMissing && !isProviderKeyFailure && !isProviderRejected && !planLimit && !billingFailure) {
            const reason = summarizeCollapsedAgentFailure({
                formatted,
                generic,
                technicalContent,
                persistedError: error,
            });
            if (reason && reason !== failedToolName) {
                const reasonLine = document.createElement('span');
                reasonLine.className = 'theia-mobile-agent-turn-failure-reason';
                reasonLine.textContent = reason;
                titleWrap.append(reasonLine);
                summary.setAttribute(
                    'aria-label',
                    `${nls.localize('qaap/mobileProjects/showFailureDetails', 'Show details')}: ${reason}`,
                );
            }
        }
        summary.append(chevron, iconWrap, titleWrap);
        ctx.appendTranscriptShellSummaryTail(summary, {
            finished: true,
            failed: true,
            copyFrom: () => {
                const technical = technicalContent?.trim();
                return technical && !planLimit && technical !== formatted
                    ? `${formatted}\n\n${ctx.contentUi.cleanTranscriptDisplayText(technical)}`
                    : formatted;
            },
        });
        if (options?.onRetry && !authChallenge) {
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'theia-mobile-agent-turn-failure-summary-retry codicon codicon-refresh';
            retryBtn.textContent = nls.localize('qaap/mobileProjects/retryTask', 'Retry task');
            retryBtn.setAttribute('aria-label', retryBtn.textContent);
            retryBtn.addEventListener('click', event => {
                event.stopPropagation();
                event.preventDefault();
                void Promise.resolve(options.onRetry!());
            });
            summary.querySelector<HTMLElement>('.theia-mobile-agent-shell-tail')?.append(retryBtn);
        }

        const body = document.createElement('div');
        body.className = 'theia-mobile-agent-shell-body';
        const message = document.createElement('p');
        message.className = 'theia-mobile-agent-turn-failure-message';
        message.textContent = formatted;
        body.append(message);

        if (planLimit) {
            if (options?.onOpenBilling) {
                const cta = document.createElement('button');
                cta.type = 'button';
                cta.className = 'theia-mobile-agent-turn-failure-plan-cta';
                cta.textContent = QaapPlanLimit.ctaLabel(planLimit);
                cta.addEventListener('click', event => {
                    event.preventDefault();
                    void Promise.resolve(options.onOpenBilling!());
                });
                body.append(cta);
            }
        } else if (authChallenge) {
            body.append(ctx.createTranscriptAgentAuthLoginCard(authChallenge, options));
            // "Couldn't confirm your sign-in" is a failed probe, so the task can simply be retried.
            if (guardRefusal?.retryable && options?.onRetry) {
                const retryBtn = document.createElement('button');
                retryBtn.type = 'button';
                retryBtn.className = 'theia-mobile-agent-turn-failure-retry codicon codicon-refresh';
                retryBtn.textContent = nls.localize('qaap/mobileProjects/retryTask', 'Retry task');
                retryBtn.setAttribute('aria-label', retryBtn.textContent);
                retryBtn.addEventListener('click', event => {
                    event.stopPropagation();
                    event.preventDefault();
                    void Promise.resolve(options.onRetry!());
                });
                body.append(retryBtn);
            }
        } else if (isProviderKeyFailure && (options?.onOpenAiFeaturesSettings || options?.onOpenAgentSignIn)) {
            const actions = document.createElement('div');
            actions.className = 'theia-mobile-agent-auth-login-actions';
            if (options?.onOpenAiFeaturesSettings) {
                const settingsBtn = document.createElement('button');
                settingsBtn.type = 'button';
                settingsBtn.className = 'theia-mobile-agent-auth-login-action theia-mod-primary codicon codicon-settings-gear';
                settingsBtn.textContent = nls.localize('qaap/mobileProjects/openHarnessSettings', 'Open Harness settings');
                settingsBtn.addEventListener('click', event => {
                    event.stopPropagation();
                    event.preventDefault();
                    void Promise.resolve(options.onOpenAiFeaturesSettings!());
                });
                actions.append(settingsBtn);
            }
            const normalizedAgentId = options?.agentId?.trim().toLowerCase();
            if (options?.onOpenAgentSignIn && normalizedAgentId && normalizedAgentId !== 'qaiq') {
                const signInBtn = document.createElement('button');
                signInBtn.type = 'button';
                signInBtn.className = 'theia-mobile-agent-auth-login-action codicon codicon-terminal';
                signInBtn.textContent = options.agentLabel
                    ? nls.localize(
                        'qaap/mobileProjects/authLoginOpenTerminalNamed',
                        'Sign in with {0} via terminal',
                        options.agentLabel,
                    )
                    : nls.localize('qaap/mobileProjects/authLoginOpenTerminal', 'Sign in via terminal');
                signInBtn.addEventListener('click', event => {
                    event.stopPropagation();
                    event.preventDefault();
                    void Promise.resolve(options.onOpenAgentSignIn!());
                });
                actions.append(signInBtn);
            }
            if (actions.childElementCount > 0) {
                body.append(actions);
            }
        } else if (billingFailure?.url) {
            const billingUrl = billingFailure.url;
            const billingBtn = document.createElement('button');
            billingBtn.type = 'button';
            billingBtn.className = 'theia-mobile-agent-auth-login-action theia-mod-primary codicon codicon-link-external';
            billingBtn.textContent = billingFailure.kind === 'model_access_disabled'
                ? nls.localize('qaap/mobileProjects/openProviderModelAccess', 'Manage model access')
                : nls.localize('qaap/mobileProjects/openProviderBilling', 'Top up credits');
            billingBtn.addEventListener('click', event => {
                event.stopPropagation();
                event.preventDefault();
                if (options?.onOpenAuthUrl) {
                    options.onOpenAuthUrl(billingUrl);
                    return;
                }
                window.open(billingUrl, '_blank', 'noopener,noreferrer');
            });
            body.append(billingBtn);
        }

        // A usage limit or a retired/unavailable model is cured by another harness or model, not by retrying the same one.
        const canChangeModel = !authChallenge && (isAgentUsageLimitText(authSample) || failureKind === 'model_unavailable' || !!billingFailure);
        const fallbackHarness = canChangeModel && options?.onContinueWithFallbackHarness ? options.fallbackHarness : undefined;

        if (isQuotaFailure && !planLimit && !authChallenge && !isProviderKeyFailure && !billingFailure?.url) {
            const hint = document.createElement('p');
            hint.className = 'theia-mobile-agent-auth-login-hint';
            const resetText = extractAgentUsageLimitResetText(authSample);
            if (fallbackHarness && resetText) {
                hint.textContent = nls.localize(
                    'qaap/mobileProjects/quotaLimitHintWithResetAndFallback',
                    'Limit resets {0}. Continue immediately with {1}, or pick another model in the composer.',
                    resetText,
                    fallbackHarness.label,
                );
            } else if (fallbackHarness) {
                hint.textContent = nls.localize(
                    'qaap/mobileProjects/quotaLimitHintWithFallback',
                    'Continue immediately with {0}, or pick another model in the composer.',
                    fallbackHarness.label,
                );
            } else {
                hint.textContent = nls.localize(
                    'qaap/mobileProjects/quotaLimitHint',
                    'Pick another model or effort in the composer, then retry. We do not change effort automatically.',
                );
            }
            body.append(hint);
        }

        if (canChangeModel && (fallbackHarness || options?.onChangeModel)) {
            const recoveryActions = document.createElement('div');
            recoveryActions.className = 'theia-mobile-agent-turn-failure-actions';
            if (fallbackHarness && options?.onContinueWithFallbackHarness) {
                const switchBtn = document.createElement('button');
                switchBtn.type = 'button';
                switchBtn.className = 'theia-mobile-agent-turn-failure-switch-harness theia-mod-primary codicon codicon-arrow-swap';
                switchBtn.textContent = nls.localize(
                    'qaap/mobileProjects/transcriptContinueWithHarness',
                    'Continue with {0}',
                    fallbackHarness.label,
                );
                switchBtn.setAttribute('aria-label', switchBtn.textContent);
                switchBtn.dataset.fallbackAgentId = fallbackHarness.agentId;
                switchBtn.addEventListener('click', event => {
                    event.stopPropagation();
                    event.preventDefault();
                    if (switchBtn.disabled) {
                        return;
                    }
                    switchBtn.disabled = true;
                    void Promise.resolve(options.onContinueWithFallbackHarness!(fallbackHarness.agentId)).finally(() => {
                        switchBtn.disabled = false;
                    });
                });
                recoveryActions.append(switchBtn);
            }
            if (options?.onChangeModel) {
                const changeModelBtn = document.createElement('button');
                changeModelBtn.type = 'button';
                changeModelBtn.className = 'theia-mobile-agent-turn-failure-change-model codicon codicon-settings-gear';
                changeModelBtn.textContent = nls.localize('qaap/mobileProjects/transcriptChangeModel', 'Change model');
                changeModelBtn.setAttribute('aria-label', changeModelBtn.textContent);
                changeModelBtn.addEventListener('click', event => {
                    event.stopPropagation();
                    event.preventDefault();
                    options.onChangeModel?.();
                });
                recoveryActions.append(changeModelBtn);
            }
            body.append(recoveryActions);
        }
        if (options?.limitResumeRow && isQuotaFailure) {
            body.append(options.limitResumeRow);
        }

        const technical = technicalContent?.trim();
        if (technical && !planLimit && technical !== formatted && technical !== error.trim()) {
            // Hide raw URL/code lines already shown in the sign-in card.
            const cleanedTechnical = ctx.contentUi.cleanTranscriptDisplayText(technical);
            const hideTechnical = !!authChallenge?.url
                && cleanedTechnical.split('\n').every(line => {
                    const trimmed = line.trim();
                    return !trimmed
                        || (authChallenge.url !== undefined && trimmed.includes(authChallenge.url))
                        || (authChallenge.userCode !== undefined && trimmed.includes(authChallenge.userCode))
                        || /^code:\s*/i.test(trimmed);
                });
            if (!hideTechnical) {
                const output = ctx.createTranscriptClampedPre(
                    cleanedTechnical,
                    'theia-mobile-agent-shell-output',
                );
                if (billingFailure) {
                    // The card already says what to do; the provider's raw log is for whoever wants it, folded.
                    const technicalDetails = document.createElement('details');
                    technicalDetails.className = 'theia-mobile-agent-turn-failure-technical';
                    const technicalSummary = document.createElement('summary');
                    technicalSummary.textContent = nls.localize('qaap/mobileProjects/failureTechnicalDetails', 'Technical details');
                    technicalDetails.append(technicalSummary, output);
                    body.append(technicalDetails);
                } else {
                    body.append(output);
                }
            }
        }
        details.append(summary, body);
        return details;
}

export function createTranscriptAgentAuthLoginCardExtracted(ctx: MobileProjectsTranscriptMessagesToolUiContext, challenge: QaapAgentAuthLoginChallenge,
        options?: {
            readonly onOpenAuthUrl?: (url: string) => void;
            readonly onOpenAgentSignIn?: () => void | Promise<void>;
            readonly onOpenAiFeaturesSettings?: () => void | Promise<void>;
            readonly onRetry?: () => void | Promise<void>;
            readonly agentLabel?: string;
            readonly agentId?: string;
        },): HTMLElement {
        const card = document.createElement('div');
        card.className = 'theia-mobile-agent-auth-login-card';
        const hint = document.createElement('p');
        hint.className = 'theia-mobile-agent-auth-login-hint';
        if (challenge.url) {
            hint.textContent = nls.localize(
                'qaap/mobileProjects/authLoginUrlHint',
                'Open the sign-in page, authorize the agent, then retry this task.',
            );
        }
        // Terminal sign-in is already described by the turn failure message: one description only.
        if (challenge.url) {
            card.append(hint);
        }

        if (challenge.userCode) {
            const codeRow = document.createElement('div');
            codeRow.className = 'theia-mobile-agent-auth-login-code-row';
            const codeLabel = document.createElement('span');
            codeLabel.className = 'theia-mobile-agent-auth-login-code-label';
            codeLabel.textContent = nls.localize('qaap/mobileProjects/authLoginCodeLabel', 'One-time code');
            const codeValue = document.createElement('code');
            codeValue.className = 'theia-mobile-agent-auth-login-code';
            codeValue.textContent = challenge.userCode;
            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'theia-mobile-agent-auth-login-copy codicon codicon-copy';
            copyBtn.textContent = nls.localizeByDefault('Copy');
            copyBtn.addEventListener('click', event => {
                event.stopPropagation();
                event.preventDefault();
                void navigator.clipboard?.writeText(challenge.userCode!).then(() => {
                    copyBtn.classList.remove('codicon-copy');
                    copyBtn.classList.add('codicon-check');
                    copyBtn.textContent = nls.localize('qaap/mobileProjects/authLoginCopied', 'Copied');
                    window.setTimeout(() => {
                        copyBtn.classList.add('codicon-copy');
                        copyBtn.classList.remove('codicon-check');
                        copyBtn.textContent = nls.localizeByDefault('Copy');
                    }, 1800);
                }).catch(() => undefined);
            });
            codeRow.append(codeLabel, codeValue, copyBtn);
            card.append(codeRow);
        }

        const actions = document.createElement('div');
        actions.className = 'theia-mobile-agent-auth-login-actions';

        if (challenge.url) {
            const openBtn = document.createElement('button');
            openBtn.type = 'button';
            openBtn.className = 'theia-mobile-agent-auth-login-action theia-mod-primary codicon codicon-link-external';
            openBtn.textContent = nls.localize('qaap/mobileProjects/authLoginOpenUrl', 'Open sign-in page');
            openBtn.addEventListener('click', event => {
                event.stopPropagation();
                event.preventDefault();
                if (options?.onOpenAuthUrl) {
                    options.onOpenAuthUrl(challenge.url!);
                    return;
                }
                window.open(challenge.url!, '_blank', 'noopener,noreferrer');
            });
            actions.append(openBtn);

            const urlLine = document.createElement('a');
            urlLine.className = 'theia-mobile-agent-auth-login-url';
            urlLine.href = challenge.url;
            urlLine.target = '_blank';
            urlLine.rel = 'noopener noreferrer';
            urlLine.textContent = challenge.url;
            urlLine.addEventListener('click', event => {
                event.stopPropagation();
                if (options?.onOpenAuthUrl) {
                    event.preventDefault();
                    options.onOpenAuthUrl(challenge.url!);
                }
            });
            card.append(urlLine);
        }

        if (options?.onOpenAgentSignIn) {
            const terminalBtn = document.createElement('button');
            terminalBtn.type = 'button';
            terminalBtn.className = 'theia-mobile-agent-auth-login-action codicon codicon-terminal';
            terminalBtn.textContent = options.agentLabel
                ? nls.localize(
                    'qaap/mobileProjects/authLoginOpenTerminalNamed',
                    'Sign in with {0} via terminal',
                    options.agentLabel,
                )
                : nls.localize('qaap/mobileProjects/authLoginOpenTerminal', 'Sign in via terminal');
            if (!challenge.url) {
                terminalBtn.classList.add('theia-mod-primary');
            }
            terminalBtn.addEventListener('click', event => {
                event.stopPropagation();
                event.preventDefault();
                void Promise.resolve(options.onOpenAgentSignIn!());
            });
            actions.append(terminalBtn);
        }

        if (options?.onRetry) {
            const retryBtn = document.createElement('button');
            retryBtn.type = 'button';
            retryBtn.className = 'theia-mobile-agent-auth-login-action theia-mod-retry codicon codicon-refresh';
            retryBtn.textContent = nls.localize('qaap/mobileProjects/retryTask', 'Retry task');
            retryBtn.addEventListener('click', event => {
                event.stopPropagation();
                event.preventDefault();
                void Promise.resolve(options.onRetry!());
            });
            actions.append(retryBtn);
        }

        if (actions.childElementCount > 0) {
            card.append(actions);
        }
        return card;
}

export function createTranscriptTextTerminalWindowExtracted(ctx: MobileProjectsTranscriptMessagesToolUiContext, content: string): HTMLElement {
        const details = document.createElement('details');
        const failed = isTranscriptErrorOutput(content);
        details.className = `theia-mobile-agent-shell-window ${failed ? 'theia-mod-failed' : 'theia-mod-done'} theia-mod-text-output`;
        details.open = shouldOpenTranscriptToolDetailsSegment({ finished: true, resultFailed: failed });
        const cleanContent = ctx.contentUi.cleanTranscriptDisplayText(content);
        const body = document.createElement('div');
        body.className = 'theia-mobile-agent-shell-body';
        body.append(ctx.createTranscriptClampedPre(cleanContent, 'theia-mobile-agent-shell-output'));
        const summary = ctx.createTranscriptShellWindowHead({
            title: failed
                ? nls.localize('qaap/mobileProjects/transcriptErrorOutput', 'Error output')
                : nls.localize('qaap/mobileProjects/transcriptTerminalOutput', 'Terminal output'),
            finished: true,
            failed,
            exitCode: failed
                ? (ctx.parseTranscriptShellExitCode(cleanContent) ?? 1)
                : ctx.parseTranscriptShellExitCode(cleanContent),
            copyFrom: () => ctx.collectTranscriptShellBodyCopyText(body),
        });
        details.append(summary, body);
        return details;
}

export function createTranscriptSegmentDetailsExtracted(ctx: MobileProjectsTranscriptMessagesToolUiContext, segment: QaapAgentMessageSegmentDTO,
        options?: { readonly defer?: boolean; readonly streaming?: boolean },): HTMLElement {
        if (segment.type === 'thinking') {
            const isStreaming = !!options?.streaming;
            const details = document.createElement('details');
            details.className = 'theia-mobile-agent-transcript-details theia-mod-thinking theia-mobile-agent-lobe-trace-block';
            // This branch renders archived thinking segments inside the
            // "Technical details" card (createTranscriptTechnicalDetailsCard),
            // which is only built for settled conversations — streaming never
            // reaches here. The live open-while-thinking / auto-collapse-on-settle
            // behaviour lives in createTranscriptThoughtBriefBlock instead.
            details.open = false;
            const summary = document.createElement('summary');
            summary.className = 'theia-mobile-agent-lobe-inspector';
            const indicator = ctx.createTranscriptTraceStatusIndicator({
                finished: !isStreaming,
                failed: false,
                kind: 'thinking',
            });
            if (isStreaming) {
                indicator.classList.add('theia-mod-thinking');
            }
            const title = document.createElement('span');
            title.className = 'theia-mobile-agent-thought-brief-title theia-mobile-agent-lobe-thinking-title';
            if (isStreaming) {
                title.classList.add('theia-mod-shimmer');
            }
            // LobeHub i18n keys: Thinking.thinking = "Deep Thinking...",
            // Thinking.thoughtWithDuration = "Deeply Thought". Kept in sync
            // with the streaming thought brief (refreshTranscriptThoughtBriefTitle)
            // and the IDE React renderer (QaapLobehubThinkingRenderer).
            title.textContent = isStreaming
                ? nls.localize('qaap/lobehub/thinking/thinking', 'Deep Thinking...')
                : nls.localize('qaap/lobehub/thinking/thought', 'Deeply Thought');
            const chevron = document.createElement('span');
            chevron.className = 'theia-mobile-agent-tool-chevron codicon codicon-chevron-right';
            chevron.setAttribute('aria-hidden', 'true');
            summary.append(indicator, title, chevron);
            const body = document.createElement('div');
            body.className = 'theia-mobile-agent-lobe-thinking-scroll';
            const content = document.createElement('div');
            content.className = 'theia-mobile-agent-thought-brief-body theia-mobile-agent-lobe-thinking-content';
            content.textContent = ctx.contentUi.cleanTranscriptDisplayText(segment.content);
            body.append(content);
            details.append(summary, body);
            return details;
        }
        if (segment.type === 'tool') {
            if (ctx.resolversUi.isTranscriptShellTool(segment.name)) {
                return ctx.createTranscriptShellDetails(segment);
            }
            if (isTranscriptWebSearchTool(segment.name)) {
                const payload = resolveTranscriptWebSearchPayload(segment);
                return createTranscriptWebSearchCard(payload, {
                    open: !segment.finished || payload.sites.length > 0,
                });
            }
            if (isTranscriptDelegationChildChipKind(resolveTranscriptDelegationToolKind(segment.name))) {
                const conversation = ctx.host.transcriptLastConv;
                const threadStore = ctx.host.conversations?.threadStore;
                const delegationCard = createTranscriptDelegationToolCard(document, segment, {
                    calls: listTranscriptDelegationCalls(conversation?.messages),
                    liveStatus: childId => liveDelegationStatus(threadStore?.getSummary(childId)),
                    openChild: childId => { void openTranscriptDelegationChild(ctx.host, childId).catch(() => undefined); },
                });
                if (delegationCard) {
                    return delegationCard;
                }
            }
            return ctx.createTranscriptToolWindow(segment, options);
        }
        const block = document.createElement('div');
        block.className = 'theia-mobile-agent-transcript-content';
        ctx.renderTranscriptRichContent(block, segment.content ?? '', {
            defer: options?.defer,
            streaming: options?.streaming,
        });
        return block;
}

export function createTranscriptClampedPreExtracted(ctx: MobileProjectsTranscriptMessagesToolUiContext, text: string, className: string): HTMLElement {
        const pre = document.createElement('pre');
        pre.className = className;
        pre.textContent = text;
        return ctx.createTranscriptClampedBlock(pre, text.split('\n').length);
}
