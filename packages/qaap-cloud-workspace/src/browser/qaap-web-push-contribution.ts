// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { QaapProjectBootstrapService } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import { qaapBootstrapFailureKind } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-types';

/** Must match mobile-shell push contribution event names. */
const QAAP_BOOTSTRAP_FAILED_EVENT = 'qaap-bootstrap-failed';
const QAAP_AGENT_COMPLETED_EVENT = 'qaap-agent-completed';
const QAAP_AGENT_CONFIRMATION_NEEDED_EVENT = 'qaap-agent-confirmation-needed';
import { fetchQaapPushVapid, sendQaapPushNotify, subscribeQaapWebPush } from './qaap-cloud-workspace-client';
import { Disposable } from '@theia/core/lib/common/disposable';
import { QaapDeferredStartup } from './qaap-deferred-startup';
import { canAttemptWebPushSubscription } from './qaap-web-push-permission';
import { QaapWorkHubNotificationSettings } from '@theia/qaap-shared-core/lib/browser/qaap-work-hub-notification-settings';

@injectable()
export class QaapWebPushContribution implements FrontendApplicationContribution {

    @inject(QaapProjectBootstrapService)
    protected readonly bootstrap: QaapProjectBootstrapService;

    @inject(QaapDeferredStartup)
    protected readonly deferredStartup: QaapDeferredStartup;

    @inject(QaapWorkHubNotificationSettings)
    protected readonly notificationSettings: QaapWorkHubNotificationSettings;

    protected deferredRegistration: Disposable | undefined;
    protected settingsListener: Disposable | undefined;

    onStart(): void {
        // Push registration (VAPID fetch + service worker subscribe) is not needed for first paint.
        this.deferredRegistration = this.deferredStartup.whenReadyAndIdle(() => {
            void this.registerWebPushSubscription();
        });
        this.bootstrap.onStateChange(state => {
            if (state.phase === 'install-failed' || state.phase === 'run-failed') {
                const kind = qaapBootstrapFailureKind(state.phase, state.error);
                if (!kind || kind === 'cancelled') {
                    return;
                }
                if (!this.notificationSettings.systemNotifications) {
                    return;
                }
                void sendQaapPushNotify({
                    title: kind === 'install' ? 'Build failed' : 'Preview failed',
                    body: state.error ?? (kind === 'install'
                        ? 'Check the terminal output and retry.'
                        : 'Check the Dev terminal and retry.'),
                    tag: kind === 'install' ? 'qaap-build-failed' : 'qaap-preview-failed',
                    kind: 'preview',
                });
            }
        });
        window.addEventListener(QAAP_BOOTSTRAP_FAILED_EVENT, this.onBootstrapFailed);
        window.addEventListener(QAAP_AGENT_COMPLETED_EVENT, this.onAgentCompleted);
        this.settingsListener = this.notificationSettings.onDidChange((): void => this.onNotificationSettingsChanged());
        window.addEventListener(QAAP_AGENT_CONFIRMATION_NEEDED_EVENT, this.onConfirmationNeeded);
    }

    onStop(): void {
        this.deferredRegistration?.dispose();
        this.settingsListener?.dispose();
        window.removeEventListener(QAAP_BOOTSTRAP_FAILED_EVENT, this.onBootstrapFailed);
        window.removeEventListener(QAAP_AGENT_COMPLETED_EVENT, this.onAgentCompleted);
        window.removeEventListener(QAAP_AGENT_CONFIRMATION_NEEDED_EVENT, this.onConfirmationNeeded);
    }

    protected readonly onBootstrapFailed = (event: Event): void => {
        if (!this.notificationSettings.systemNotifications) {
            return;
        }
        const detail = (event as CustomEvent<{ error?: string; kind?: 'install' | 'preview' }>).detail;
        const kind = detail?.kind === 'preview' ? 'preview' : 'install';
        void sendQaapPushNotify({
            title: kind === 'install' ? 'Build failed' : 'Preview failed',
            body: detail?.error ?? (kind === 'install'
                ? 'Check the terminal output and retry.'
                : 'Check the Dev terminal and retry.'),
            tag: kind === 'install' ? 'qaap-build-failed' : 'qaap-preview-failed',
            kind: 'preview',
        });
    };

    protected readonly onAgentCompleted = (event: Event): void => {
        if (!this.notificationSettings.systemNotifications) {
            return;
        }
        // Only push when the app is backgrounded/locked — a foreground tab already shows the
        // in-app notification, so a system push would be redundant noise.
        if (document.visibilityState === 'visible') {
            return;
        }
        const detail = (event as CustomEvent<{ agentName?: string; conversationId?: string }>).detail;
        if (!detail?.conversationId) {
            return;
        }
        void sendQaapPushNotify({
            title: 'Agent finished',
            body: detail?.agentName
                ? `${detail.agentName} completed its task.`
                : 'Your agent completed its task.',
            tag: 'qaap-agent-done',
            kind: 'finished',
            route: 'conversation',
            conversationId: detail.conversationId,
        });
    };

    protected readonly onConfirmationNeeded = (event: Event): void => {
        if (!this.notificationSettings.systemNotifications) {
            return;
        }
        // The agent is blocked waiting on the user — always push, even if the tab is foregrounded
        // but the OS has hidden it (split-screen, screen off). Same `tag` collapses repeats from
        // chained confirmations into a single visible notification.
        const detail = (event as CustomEvent<{ agentName?: string; conversationId?: string }>).detail;
        if (!detail?.conversationId) {
            return;
        }
        if (document.visibilityState === 'visible' && !document.hidden) {
            return;
        }
        void sendQaapPushNotify({
            title: 'Agent needs your confirmation',
            body: detail?.agentName
                ? `${detail.agentName} is waiting for you to approve a tool call.`
                : 'Your agent is waiting for you to approve a tool call.',
            tag: 'qaap-agent-confirm',
            kind: 'attention',
            route: 'conversation',
            conversationId: detail.conversationId,
        });
    };

    /** Turning notifications off drops the browser subscription; turning them back on re-subscribes. */
    protected onNotificationSettingsChanged(): void {
        if (this.notificationSettings.systemNotifications) {
            void this.registerWebPushSubscription({ userGesture: true });
        } else {
            void this.unsubscribeWebPush();
        }
    }

    protected async unsubscribeWebPush(): Promise<void> {
        if (!('serviceWorker' in navigator)) {
            return;
        }
        try {
            const registration = await navigator.serviceWorker.ready;
            const subscription = await registration.pushManager.getSubscription();
            await subscription?.unsubscribe();
        } catch (err) {
            console.warn('[qaap] Web Push unsubscribe failed', err);
        }
    }

    protected async registerWebPushSubscription(options?: { readonly userGesture?: boolean }): Promise<void> {
        if (!this.notificationSettings.systemNotifications) {
            return;
        }
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
            return;
        }
        // Never call pushManager.subscribe() when notification permission is denied, or on boot /
        // cross-tab storage sync before the user has granted permission with an active gesture.
        const permission = typeof Notification !== 'undefined' ? Notification.permission : undefined;
        const userActivation = (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation;
        const activeUserGesture = !!options?.userGesture && (userActivation ? userActivation.isActive === true : true);
        if (!canAttemptWebPushSubscription(permission, { userGesture: activeUserGesture })) {
            return;
        }
        const vapid = await fetchQaapPushVapid();
        if (!vapid.enabled || !vapid.publicKey) {
            return;
        }
        try {
            const registration = await navigator.serviceWorker.ready;
            let subscription = await registration.pushManager.getSubscription();
            if (!subscription) {
                subscription = await registration.pushManager.subscribe({
                    userVisibleOnly: true,
                    applicationServerKey: urlBase64ToUint8Array(vapid.publicKey),
                });
            }
            const json = subscription.toJSON();
            if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) {
                return;
            }
            await subscribeQaapWebPush({
                subscription: {
                    endpoint: json.endpoint,
                    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
                },
            });
        } catch (err) {
            console.warn('[qaap] Web Push subscription failed', err);
        }
    }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const buffer = new ArrayBuffer(raw.length);
    const output = new Uint8Array(buffer);
    for (let i = 0; i < raw.length; i++) {
        output[i] = raw.charCodeAt(i);
    }
    return output;
}
