// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core/lib/common/nls';
import { QAAP_NOTIFICATION_KINDS, type QaapNotificationKind } from '@theia/qaap-shared-core/lib/common/qaap-notification-kinds';

export interface MobileWorkHubNotificationsSectionOptions {
    /** Kinds this app can notify about; the others are not offered. */
    readonly kinds?: readonly QaapNotificationKind[];
    readonly loadDisabled: () => Promise<readonly QaapNotificationKind[] | undefined>;
    readonly saveDisabled: (disabled: readonly QaapNotificationKind[]) => Promise<readonly QaapNotificationKind[]>;
    /** What this browser last knew, shown while the account's own answer arrives. */
    readonly knownDisabled: readonly QaapNotificationKind[];
    readonly createRow: (title: string, description: string, control: HTMLElement) => HTMLElement;
    readonly createToggle: (checked: boolean, label: string, onChange: (checked: boolean) => void) => HTMLElement;
    readonly onError: (message: string) => void;
}

/** Settings → Notifications: one switch per kind of notification, for the whole account. */
export class MobileWorkHubNotificationsSection {

    readonly node: HTMLElement = document.createElement('div');

    protected disabled: QaapNotificationKind[];
    protected readonly inputs = new Map<QaapNotificationKind, HTMLInputElement>();
    /** Saves run one after another: the last switch touched wins. */
    protected saving: Promise<void> = Promise.resolve();
    protected touched = false;

    constructor(protected readonly options: MobileWorkHubNotificationsSectionOptions) {
        this.disabled = [...options.knownDisabled];
        this.node.className = 'theia-mobile-work-hub-settings-card qaap-notification-kinds';
        for (const kind of options.kinds ?? QAAP_NOTIFICATION_KINDS) {
            const { title, description } = describeKind(kind);
            const toggle = options.createToggle(!this.disabled.includes(kind), title, checked => this.set(kind, checked));
            this.inputs.set(kind, toggle.querySelector('input')!);
            this.node.append(options.createRow(title, description, toggle));
        }
    }

    async load(): Promise<void> {
        const disabled = await this.options.loadDisabled().catch(() => undefined);
        // A switch moved meanwhile is newer than this answer.
        if (disabled && !this.touched) {
            this.disabled = [...disabled];
            this.draw();
        }
    }

    /** With notifications off on this device the switches still belong to the account, but say nothing here. */
    setEnabled(enabled: boolean): void {
        this.node.classList.toggle('theia-mod-disabled', !enabled);
        this.inputs.forEach(input => { input.disabled = !enabled; });
    }

    protected set(kind: QaapNotificationKind, on: boolean): void {
        this.touched = true;
        this.disabled = QAAP_NOTIFICATION_KINDS.filter(entry => entry === kind ? !on : this.disabled.includes(entry));
        const wanted = this.disabled;
        this.saving = this.saving.then(async () => {
            if (wanted !== this.disabled) {
                return;
            }
            try {
                await this.options.saveDisabled(wanted);
            } catch {
                if (wanted === this.disabled) {
                    this.disabled = QAAP_NOTIFICATION_KINDS.filter(entry => entry === kind ? on : this.disabled.includes(entry));
                    this.draw();
                }
                this.options.onError(nls.localize('qaap/notificationsSection/saveFailed', "Couldn't save the change. Try again."));
            }
        });
    }

    protected draw(): void {
        this.inputs.forEach((input, kind) => { input.checked = !this.disabled.includes(kind); });
    }
}

function describeKind(kind: QaapNotificationKind): { readonly title: string; readonly description: string } {
    switch (kind) {
        case 'finished':
            return {
                title: nls.localize('qaap/notificationsSection/finished', 'Finished tasks'),
                description: nls.localize('qaap/notificationsSection/finishedDescription', 'An agent finished, failed or paused.'),
            };
        case 'attention':
            return {
                title: nls.localize('qaap/notificationsSection/attention', 'Questions and permission requests'),
                description: nls.localize('qaap/notificationsSection/attentionDescription', 'An agent stopped and is waiting for you.'),
            };
        case 'automation':
            return {
                title: nls.localize('qaap/notificationsSection/automation', 'Automations'),
                description: nls.localize('qaap/notificationsSection/automationDescription', 'The result of a scheduled task.'),
            };
        case 'pull-request':
            return {
                title: nls.localize('qaap/notificationsSection/pullRequest', 'Pull requests'),
                description: nls.localize('qaap/notificationsSection/pullRequestDescription', 'Checks, reviews and conflicts of the pull requests you follow.'),
            };
        case 'github-task':
            return {
                title: nls.localize('qaap/notificationsSection/githubTask', 'Tasks from GitHub'),
                description: nls.localize('qaap/notificationsSection/githubTaskDescription', 'Progress of the tasks started from an issue.'),
            };
        case 'handoff':
            return {
                title: nls.localize('qaap/notificationsSection/handoff', 'Conversations moved to the cloud'),
                description: nls.localize('qaap/notificationsSection/handoffDescription', 'Work from your computer is ready on your phone.'),
            };
        case 'preview':
            return {
                title: nls.localize('qaap/notificationsSection/preview', 'Failed builds and previews'),
                description: nls.localize('qaap/notificationsSection/previewDescription', 'Your app could not be installed or started.'),
            };
    }
}
