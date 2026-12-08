// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { nls } from '@theia/core/lib/common/nls';
import { MessageService } from '@theia/core/lib/common/message-service';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import {
    fetchQaapTenantRuntimeStatusResult,
    touchQaapTenantRuntime,
} from './qaap-cloud-workspace-client';
import { Disposable } from '@theia/core/lib/common/disposable';
import { QaapDeferredStartup, QaapVisibleInterval } from './qaap-deferred-startup';

const ACTIVITY_THROTTLE_MS = 20_000;
const STATUS_POLL_MS = 15_000;

/** Browser-side activity signals and lightweight runtime-state feedback. */
@injectable()
export class QaapTenantRuntimeUiContribution implements FrontendApplicationContribution {

    @inject(WorkspaceService)
    protected readonly workspace: WorkspaceService;

    @inject(MessageService)
    protected readonly messages: MessageService;

    @inject(QaapDeferredStartup)
    protected readonly deferredStartup: QaapDeferredStartup;

    protected activityHandler: (() => void) | undefined;
    protected visibilityHandler: (() => void) | undefined;
    protected statusPoll: QaapVisibleInterval | undefined;
    protected deferredStart: Disposable | undefined;
    protected stopped = false;
    protected runtimeUnavailable = false;
    protected lastActivityAt = 0;
    protected lastState: string | undefined;

    onStart(): void {
        this.activityHandler = () => this.touch('user');
        this.visibilityHandler = () => {
            if (document.visibilityState === 'visible') {
                this.touch('user');
            }
        };
        for (const event of ['keydown', 'pointerdown', 'touchstart', 'wheel']) {
            window.addEventListener(event, this.activityHandler, { passive: true });
        }
        document.addEventListener('visibilitychange', this.visibilityHandler);
        this.workspace.onWorkspaceLocationChanged(() => {
            this.lastActivityAt = 0;
            this.touch('workspace');
            void this.refreshStatus();
        });
        // Non-critical at boot: every proxied HTTP request already counts as backend activity and the
        // status only drives informational toasts. Start after ready + idle; poll only while visible.
        this.deferredStart = this.deferredStartup.whenReadyAndIdle(() => {
            void this.workspace.ready.then(() => {
                if (this.stopped) {
                    return;
                }
                this.touch('workspace');
                void this.refreshStatus();
                this.statusPoll = new QaapVisibleInterval(() => { void this.refreshStatus(); }, STATUS_POLL_MS);
            });
        });
    }

    onStop(): void {
        if (this.activityHandler) {
            for (const event of ['keydown', 'pointerdown', 'touchstart', 'wheel']) {
                window.removeEventListener(event, this.activityHandler);
            }
        }
        if (this.visibilityHandler) {
            document.removeEventListener('visibilitychange', this.visibilityHandler);
        }
        this.stopped = true;
        this.deferredStart?.dispose();
        this.statusPoll?.dispose();
        this.statusPoll = undefined;
    }

    protected touch(reason: 'user' | 'workspace'): void {
        if (this.runtimeUnavailable) {
            return;
        }
        const now = Date.now();
        if (now - this.lastActivityAt < ACTIVITY_THROTTLE_MS) {
            return;
        }
        this.lastActivityAt = now;
        void touchQaapTenantRuntime(reason);
    }

    protected async refreshStatus(): Promise<void> {
        if (this.runtimeUnavailable) {
            return;
        }
        const result = await fetchQaapTenantRuntimeStatusResult();
        if (result.kind === 'transient-error') {
            // Keep polling and activity touches active so hosted sessions recover after brief offline/5xx glitches.
            return;
        }
        if (result.kind === 'unsupported') {
            // Authoritative 404/501 (no hosted tenant runtime): stop 15s polling and input touches.
            this.runtimeUnavailable = true;
            this.statusPoll?.dispose();
            this.statusPoll = undefined;
            return;
        }
        const status = result.status;
        if (status.reaperEnabled === false
            && status.state === 'active'
            && typeof (window as { electronTheiaCore?: unknown }).electronTheiaCore !== 'undefined') {
            // Local Electron desktop without a hosted reaper never transitions into sleeping/waking states.
            this.runtimeUnavailable = true;
            this.statusPoll?.dispose();
            this.statusPoll = undefined;
            return;
        }
        if (status.state === this.lastState) {
            return;
        }
        const previous = this.lastState;
        this.lastState = status.state;
        if (status.state === 'starting' && previous !== 'starting') {
            this.messages.info(nls.localize(
                'qaap/tenantRuntime/starting',
                'Waking your workspace…',
            ));
        } else if (status.state === 'stopped' && previous !== 'stopped') {
            this.messages.info(nls.localize(
                'qaap/tenantRuntime/stopped',
                'Your workspace is sleeping to save resources. It will wake automatically when needed.',
            ));
        } else if (status.state === 'error' && previous !== 'error') {
            this.messages.warn(nls.localize(
                'qaap/tenantRuntime/error',
                'The workspace runtime needs attention before it can be used.',
            ));
        }
    }
}
