// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import {
    approveAgentRequest,
    approveAgentRequestForConversation,
    markAgentApprovalOptimisticallyResolved,
    rejectAgentRequest,
    unmarkAgentApprovalOptimisticallyResolved,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-approval-client';
import { MobileSnackbar } from '@theia/qaap-mobile-shell/lib/browser/mobile-snackbar';
import { setTranscriptApprovalCardBusy, TRANSCRIPT_APPROVAL_CARD_CLASS } from './qaap-transcript-approval-card-ui';

export interface TranscriptApprovalRespondCallbacks {
    readonly onSettled?: () => void;
    /** Called when the decision fails (and was not expired) so callers can restore an optimistically dismissed card. */
    readonly onRollback?: () => void;
}

/** Approve or reject a VPS tool permission and surface failures in the mobile snackbar. */
export async function respondToTranscriptApproval(
    approvalId: string,
    action: 'approve' | 'approve-conversation' | 'reject',
    options: {
        readonly card?: HTMLElement;
        readonly fromEvent?: Event;
        readonly callbacks?: TranscriptApprovalRespondCallbacks;
    } = {},
): Promise<boolean> {
    options.fromEvent?.stopPropagation();
    options.fromEvent?.preventDefault();
    markAgentApprovalOptimisticallyResolved(approvalId);
    const card = options.card ?? (options.fromEvent?.currentTarget instanceof HTMLElement
        ? options.fromEvent.currentTarget.closest<HTMLElement>(`.${TRANSCRIPT_APPROVAL_CARD_CLASS}`) ?? undefined
        : undefined);
    if (card) {
        setTranscriptApprovalCardBusy(card, true);
    }
    try {
        const result = action === 'approve'
            ? await approveAgentRequest(approvalId)
            : action === 'approve-conversation'
                ? await approveAgentRequestForConversation(approvalId)
                : await rejectAgentRequest(approvalId);
        if (result.ok) {
            card?.remove();
            options.callbacks?.onSettled?.();
            return true;
        }
        // Cast: the shared-core DTO gains `expired` in this same change; older builds of it lack the field.
        if ((result as { expired?: boolean }).expired) {
            // The task already ended: the approval is stale, not a failure, so drop the card quietly.
            MobileSnackbar.show(nls.localize('qaap/mobileProjects/transcriptApprovalExpired', 'Approval expired.'), { duration: 2600 });
            card?.remove();
            options.callbacks?.onSettled?.();
            return false;
        }
        unmarkAgentApprovalOptimisticallyResolved(approvalId);
        const fallback = action !== 'reject'
            ? nls.localize(
                'qaap/mobileProjects/transcriptApprovalApproveFailed',
                'Could not approve this action. It may have expired — check the approval bar below or send a follow-up.',
            )
            : nls.localize(
                'qaap/mobileProjects/transcriptApprovalRejectFailed',
                'Could not reject this action. It may have expired — refresh the task or send a follow-up.',
            );
        MobileSnackbar.show(result.error ?? fallback, { kind: 'warning', duration: 4200 });
        if (card) {
            setTranscriptApprovalCardBusy(card, false);
        }
        options.callbacks?.onRollback?.();
        return false;
    } catch (error) {
        unmarkAgentApprovalOptimisticallyResolved(approvalId);
        const detail = error instanceof Error ? error.message : String(error);
        MobileSnackbar.show(nls.localize(
            'qaap/mobileProjects/transcriptApprovalTransportFailed',
            'Could not update this approval: {0}. Refresh the task and try again.',
            detail,
        ), { kind: 'warning', duration: 4200 });
        if (card) {
            setTranscriptApprovalCardBusy(card, false);
        }
        options.callbacks?.onRollback?.();
        return false;
    }
}
