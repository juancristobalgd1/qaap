// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable, optional, postConstruct } from '@theia/core/shared/inversify';
import { Emitter, Event } from '@theia/core/lib/common/event';
import { nls } from '@theia/core/lib/common/nls';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import type { QaapSidebarNotice } from '../common/qaap-sidebar-notice';
import { QaapCloudHandoffService, type QaapCloudHandoffNoticeState } from './qaap-cloud-handoff-service';
import type { QaapSidebarNoticeContribution } from './qaap-sidebar-notice-service';

/** How often a linked computer asks whether the cloud answers (the link check has its own 15 s timeout). */
export const QAAP_CLOUD_HANDOFF_NOTICE_POLL_MS = 5 * 60_000;
/** A failed move is only worth a notice for this long (the user has surely seen the toast and moved on after that). */
export const QAAP_CLOUD_HANDOFF_FAILURE_NOTICE_TTL_MS = 6 * 60 * 60_000;

/**
 * Sidebar notices about the desktop ↔ cloud link (desktop app linked to qaaq.dev only):
 * - error: the last move to the cloud / bring back failed (until one succeeds);
 * - warning: the computer is linked but the cloud does not answer the link check;
 * - warning: the cloud revoked the link.
 * Automatic handoffs (the laptop went to sleep) run in the background and report nothing the renderer can read today,
 * so only what the renderer itself saw is covered.
 */
@injectable()
export class QaapCloudHandoffNoticeContribution implements QaapSidebarNoticeContribution, FrontendApplicationContribution {

    @inject(QaapCloudHandoffService) @optional()
    protected readonly handoff: QaapCloudHandoffService | undefined;

    protected timer: ReturnType<typeof setInterval> | undefined;
    protected readonly onDidChangeEmitter = new Emitter<void>();
    readonly onDidChange: Event<void> = this.onDidChangeEmitter.event;

    protected now(): number {
        return Date.now();
    }

    @postConstruct()
    protected init(): void {
        this.handoff?.onDidChange(() => this.onDidChangeEmitter.fire());
    }

    onStart(): void {
        if (!this.handoff || this.timer) {
            return;
        }
        this.timer = setInterval(() => {
            const handoff = this.handoff;
            // Only a computer that is (or was) linked has a link worth checking: the others cost nothing.
            if (handoff && (handoff.isLinked() || handoff.getNoticeState().cloudUnreachable)) {
                void handoff.refreshStatus();
            }
        }, QAAP_CLOUD_HANDOFF_NOTICE_POLL_MS);
    }

    onStop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    ownsNotice(id: string): boolean {
        return id === 'cloud-handoff-failed' || id === 'cloud-link-revoked' || id === 'cloud-unreachable';
    }

    /** Off the desktop app there is nothing to wait for; on it, the link check must have answered once. */
    isReady(): boolean {
        return !this.handoff || this.handoff.hasCheckedStatus();
    }

    getNotices(): readonly QaapSidebarNotice[] {
        return this.handoff ? this.buildNotices(this.handoff.getNoticeState(), this.now()) : [];
    }

    buildNotices(state: QaapCloudHandoffNoticeState, now: number): QaapSidebarNotice[] {
        const notices: QaapSidebarNotice[] = [];
        if (state.lastFailure && now - state.lastFailure.at < QAAP_CLOUD_HANDOFF_FAILURE_NOTICE_TTL_MS) {
            notices.push({
                id: 'cloud-handoff-failed',
                severity: 'error',
                title: nls.localize('qaap/sidebarNotice/cloud/failedTitle', 'Moving to Qaaq cloud failed'),
                description: state.lastFailure.message,
            });
        }
        if (state.linkRevoked) {
            notices.push({
                id: 'cloud-link-revoked',
                severity: 'warning',
                title: nls.localize('qaap/sidebarNotice/cloud/revokedTitle', 'This computer is no longer linked to Qaaq cloud'),
                description: nls.localize('qaap/sidebarNotice/cloud/revokedDescription',
                    'The link was removed from your qaaq.dev account. Link this computer again to move tasks to the cloud.'),
                action: this.linkSettingsAction(),
            });
        } else if (state.cloudUnreachable) {
            notices.push({
                id: 'cloud-unreachable',
                severity: 'warning',
                title: nls.localize('qaap/sidebarNotice/cloud/unreachableTitle', 'Qaaq cloud is not responding'),
                description: nls.localize('qaap/sidebarNotice/cloud/unreachableDescription',
                    'This computer is linked, but qaaq.dev did not answer. Moving tasks to the cloud, also when this computer sleeps, will not work until it does.'),
                action: this.linkSettingsAction(),
            });
        }
        return notices;
    }

    protected linkSettingsAction(): QaapSidebarNotice['action'] {
        return {
            label: nls.localize('qaap/sidebarNotice/cloud/openSettings', 'Open Settings'),
            run: () => { this.handoff?.openLinkSettings(); },
        };
    }
}
