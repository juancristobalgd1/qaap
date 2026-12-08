// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';

/**
 * Structured "you hit a plan boundary" signal shared by the backend (active-repo limit, workspace
 * storage limit) and the frontends (clone dialog, transcript failure card).
 *
 * HTTP/job responses carry `code: 'plan_limit'` plus a {@link QaapPlanLimitReason}. Agent turns only
 * persist free text (the CLI log), so the same signal rides in it as a machine-readable tag
 * (`[qaap:plan_limit:<reason>]`) that the failure card strips and turns into a localized message + CTA.
 */
export const QAAP_PLAN_LIMIT_CODE = 'plan_limit';

/** Legacy repo-cap code: still sent as `error` in the 403 body for older clients, and still accepted by the UI; jobs now report {@link QAAP_PLAN_LIMIT_CODE}. */
export const QAAP_PLAN_REPO_LIMIT_CODE = 'plan_repo_limit';

export type QaapPlanLimitReason = 'repo_limit' | 'storage_limit';

/** Command that opens the billing (plan) sheet; registered by the Work Hub, executed by lower layers by id. */
export const QAAP_OPEN_BILLING_COMMAND_ID = 'qaap.workHub.openBilling';

export type QaapPlanLimitCta = 'upgrade';

const PLAN_LIMIT_REASONS: readonly QaapPlanLimitReason[] = ['repo_limit', 'storage_limit'];

/** Anchored: only a tag that opens the text counts, so an agent echoing one mid-output cannot forge a paywall. */
const PLAN_LIMIT_TAG = /^\s*\[qaap:plan_limit:([a-z_]+)\]\s*/;

export class QaapPlanLimit {

    /** True for the job/HTTP error codes that mean "plan boundary" (new and legacy). */
    static isPlanLimitCode(code: string | undefined): boolean {
        return code === QAAP_PLAN_LIMIT_CODE || code === QAAP_PLAN_REPO_LIMIT_CODE;
    }

    /** Tag prepended to an agent log / failure reason so the frontend can recognise the cause. */
    static tag(reason: QaapPlanLimitReason): string {
        return `[qaap:${QAAP_PLAN_LIMIT_CODE}:${reason}]`;
    }

    /** Reason carried by a tagged text, if any (unknown reasons are ignored). */
    static parse(text: string | undefined): QaapPlanLimitReason | undefined {
        const match = text ? PLAN_LIMIT_TAG.exec(text) : null;
        const reason = match?.[1] as QaapPlanLimitReason | undefined;
        return reason && PLAN_LIMIT_REASONS.includes(reason) ? reason : undefined;
    }

    /**
     * Reason of a plan-limit HTTP error body (`{ code: 'plan_limit', reason }`, or the legacy `plan_repo_limit`
     * repo cap), `undefined` when the body is not a plan-limit refusal.
     */
    static fromResponseBody(code: string | undefined, body: string | undefined): QaapPlanLimitReason | undefined {
        if (!QaapPlanLimit.isPlanLimitCode(code)) {
            return undefined;
        }
        try {
            const reason = (JSON.parse(body ?? '') as { reason?: unknown }).reason;
            if (typeof reason === 'string' && (PLAN_LIMIT_REASONS as readonly string[]).includes(reason)) {
                return reason as QaapPlanLimitReason;
            }
        } catch {
            // Not JSON: the code alone still names a plan boundary; the repo cap is the one without a reason.
        }
        return 'repo_limit';
    }

    static strip(text: string): string {
        return text.replace(PLAN_LIMIT_TAG, '').trim();
    }

    static cta(_reason: QaapPlanLimitReason): QaapPlanLimitCta {
        return 'upgrade';
    }

    static ctaLabel(_reason: QaapPlanLimitReason): string {
        return nls.localize('qaap/planLimit/ctaUpgrade', 'Upgrade plan');
    }

    /** Localized, plan-name-free sentence the UI shows for each boundary. */
    static describe(reason: QaapPlanLimitReason): string {
        switch (reason) {
            case 'repo_limit':
                return nls.localize('qaap/planLimit/repoLimit', 'You have reached the number of active repositories your plan allows. Upgrade your plan or remove a clone to open another.');
            case 'storage_limit':
                return nls.localize('qaap/planLimit/storageLimit', 'Your workspace is over its storage limit. Free some space or upgrade to Pro.');
        }
    }

    /** Tagged English text as written by the backend into an agent log. */
    static tagged(reason: QaapPlanLimitReason, text: string): string {
        return `${QaapPlanLimit.tag(reason)} ${text}`;
    }
}
