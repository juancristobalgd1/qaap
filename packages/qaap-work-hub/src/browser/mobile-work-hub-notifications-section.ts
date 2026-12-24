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
    protected lastChange = 0;
    /** What the account has, as far as this device knows: a save that fails goes back to it. */
    protected saved: readonly QaapNotificationKind[];
    /** Switches moved here; everything else in a save is what the account has. */
    protected readonly changes = new Map<QaapNotificationKind, boolean>();
    protected loading: Promise<void> | undefined;
    /** The account answered: only then is a save the account's own list plus the change. */
    protected loaded = false;

    constructor(protected readonly options: MobileWorkHubNotificationsSectionOptions) {
        this.disabled = [...options.knownDisabled];
        this.saved = this.disabled;
        this.node.className = 'theia-mobile-work-hub-settings-card qaap-notification-kinds';
        for (const kind of options.kinds ?? QAAP_NOTIFICATION_KINDS) {
            const { title, description } = describeKind(kind);
            const toggle = options.createToggle(!this.disabled.includes(kind), title, checked => this.set(kind, checked));
            this.inputs.set(kind, toggle.querySelector('input')!);
            this.node.append(options.createRow(title, description, toggle));
        }
    }

    load(): Promise<void> {
        this.loading = this.options.loadDisabled().catch(() => undefined).then(disabled => {
            if (disabled) {
                this.loaded = true;
                this.saved = disabled;
                // A switch moved meanwhile is newer than this answer; the others are the account's.
                this.disabled = QAAP_NOTIFICATION_KINDS.filter(kind => this.changes.has(kind) ? !this.changes.get(kind) : disabled.includes(kind));
                this.draw();
            }
        });
        return this.loading;
    }

    /** With notifications off on this device the switches still belong to the account, but say nothing here. */
    setEnabled(enabled: boolean): void {
        this.node.classList.toggle('theia-mod-disabled', !enabled);
        this.inputs.forEach(input => { input.disabled = !enabled; });
    }

    protected set(kind: QaapNotificationKind, on: boolean): void {
        this.changes.set(kind, on);
        this.disabled = QAAP_NOTIFICATION_KINDS.filter(entry => entry === kind ? !on : this.disabled.includes(entry));
        const change = ++this.lastChange;
        this.saving = this.saving.then(async () => {
            try {
                // Saving what this device remembers, before the account answered, would overwrite its other switches.
                await this.loading;
                if (!this.loaded) {
                    await this.load();
                }
                if (change !== this.lastChange) {
                    return;
                }
                if (!this.loaded) {
                    throw new Error('The account preferences could not be read');
                }
                const wanted = this.disabled;
                await this.options.saveDisabled(wanted);
                this.saved = wanted;
                if (change === this.lastChange) {
                    this.changes.clear();
                }
            } catch {
                if (change !== this.lastChange) {
                    // The save of the newer switch carries this one too.
                    return;
                }
                // Every switch moved since the last good save goes back, not only the last one.
                this.changes.clear();
                this.disabled = [...this.saved];
                this.draw();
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
