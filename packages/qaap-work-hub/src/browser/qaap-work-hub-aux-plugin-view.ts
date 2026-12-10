// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { Event } from '@theia/core/lib/common/event';
import { nls } from '@theia/core/lib/common/nls';
import { createQaapPluginIcon } from '@theia/qaap-plugins/lib/browser/qaap-plugin-icon';
import type { QaapInstalledPluginDTO, QaapPluginAppDTO } from '@theia/qaap-plugins/lib/common/qaap-plugin-types';

export interface QaapWorkHubAuxPluginsHost {
    listInstalled(): Promise<readonly QaapInstalledPluginDTO[]>;
    readonly onDidChangeInstalled: Event<void>;
    readApp(pluginId: string, appId: string): Promise<string>;
    openMarketplace(): void;
}

export const QAAP_WORK_HUB_NO_AUX_PLUGINS: QaapWorkHubAuxPluginsHost = {
    listInstalled: async () => [],
    onDidChangeInstalled: () => Disposable.NULL,
    readApp: async () => { throw new Error('Plugin apps are unavailable.'); },
    openMarketplace: () => undefined,
};

export interface QaapWorkHubPluginApp extends QaapPluginAppDTO {
    readonly key: string;
    readonly plugin: QaapInstalledPluginDTO;
}

export function createQaapWorkHubPluginIcon(iconUrl: string | undefined, small = false): HTMLElement {
    const classes = small ? 'qaap-plugins-icon qaap-work-hub-aux-plugin-icon-small' : 'qaap-plugins-icon';
    return createQaapPluginIcon(iconUrl, classes);
}

/**
 * Each app owns its own sandboxed frame for the life of its tab. Switching tabs hides the
 * frame so the app keeps its in-memory state. Closing a tab or updating its plugin disposes it.
 */
export class QaapWorkHubAuxPluginView {
    readonly element = document.createElement('section');
    protected readonly frames = new Map<string, { readonly sha: string; readonly content: HTMLElement }>();

    constructor(protected readonly host: QaapWorkHubAuxPluginsHost) {
        this.element.className = 'qaap-work-hub-aux-plugin';
        this.element.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/pluginApp', 'Plugin app'));
        this.element.hidden = true;
    }

    reconcile(openApps: ReadonlyMap<string, QaapWorkHubPluginApp>): void {
        for (const [key, frame] of this.frames) {
            if (openApps.get(key)?.plugin.sha !== frame.sha) {
                frame.content.remove();
                this.frames.delete(key);
            }
        }
    }

    show(app: QaapWorkHubPluginApp | undefined): void {
        for (const [key, frame] of this.frames) {
            frame.content.hidden = key !== app?.key;
        }
        if (!app || this.frames.has(app.key)) {
            return;
        }
        const content = document.createElement('div');
        content.className = 'qaap-work-hub-aux-plugin-app';
        this.frames.set(app.key, { sha: app.plugin.sha, content });
        this.element.append(content);
        void this.loadApp(app, content);
    }

    protected async loadApp(app: QaapWorkHubPluginApp, content: HTMLElement): Promise<void> {
        const status = document.createElement('p');
        status.className = 'qaap-work-hub-aux-plugin-message';
        status.setAttribute('role', 'status');
        status.textContent = nls.localize('qaap/workHubAuxPanel/pluginAppLoading', 'Loading the app…');
        content.replaceChildren(status);
        try {
            const html = await this.host.readApp(app.plugin.id, app.id);
            if (this.frames.get(app.key)?.content !== content) {
                return;
            }
            const frame = document.createElement('iframe');
            frame.title = app.title;
            frame.setAttribute('sandbox', 'allow-scripts allow-downloads');
            frame.referrerPolicy = 'no-referrer';
            // The app document is opaque to the host and may only use assets included in the document.
            const csp = "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; "
                + "font-src data:; media-src data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'";
            frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">${html}`;
            content.replaceChildren(frame);
        } catch {
            if (this.frames.get(app.key)?.content !== content) {
                return;
            }
            status.textContent = nls.localize('qaap/workHubAuxPanel/pluginAppFailed', 'The app could not be opened.');
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'qaap-work-hub-aux-panel-plugin-open';
            retry.textContent = nls.localize('qaap/workHubAuxPanel/pluginAppRetry', 'Try again');
            retry.addEventListener('click', () => { void this.loadApp(app, content); }, { once: true });
            content.append(retry);
        }
    }
}
