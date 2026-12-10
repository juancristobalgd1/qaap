// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapPluginsClient } from '@theia/qaap-plugins/lib/browser/qaap-plugins-client';
import { onDidChangeQaapPluginsInstalled } from '@theia/qaap-plugins/lib/browser/qaap-plugins-installed-changed';
import { getQaapPluginsMarketplaceEntry } from '@theia/qaap-composer/lib/common/qaap-plugins-marketplace-entry';
import type { QaapWorkHubAuxPluginsHost } from './qaap-work-hub-aux-plugin-view';

/**
 * The Work Hub's side of the plugin feature: the right panel's plugin host, backed by the plugin client, the
 * installed-change event, the marketplace entry the composer already uses, and the chat composer of the Work Hub.
 */
export class QaapWorkHubPluginsBridge implements QaapWorkHubAuxPluginsHost {

    protected readonly client = new QaapPluginsClient();

    readonly onDidChangeInstalled = onDidChangeQaapPluginsInstalled;

    listInstalled(): ReturnType<QaapWorkHubAuxPluginsHost['listInstalled']> {
        return this.client.listInstalled();
    }

    setEnabled(pluginId: string, enabled: boolean): Promise<unknown> {
        return this.client.setInstalledEnabled(pluginId, enabled);
    }

    /**
     * Appends `text` to the visible chat composer, with a space when the draft does not end in one, and focuses it.
     * The composer reads its draft from the input event, so the event is dispatched like a typed change.
     */
    insertComposerText(text: string): boolean {
        const input = Array.from(document.querySelectorAll<HTMLTextAreaElement>('.theia-mobile-projects-sticky-composer-input'))
            .find(candidate => candidate.isConnected && candidate.offsetParent !== null);
        if (!input) {
            return false;
        }
        const current = input.value;
        const separator = current.length === 0 || /\s$/.test(current) ? '' : ' ';
        const next = `${current}${separator}${text}`;
        input.value = next;
        input.focus();
        input.setSelectionRange(next.length, next.length);
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        return true;
    }

    openMarketplace(): void {
        getQaapPluginsMarketplaceEntry()?.open('browse');
    }
}
