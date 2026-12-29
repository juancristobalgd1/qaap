// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Disposable } from '@theia/core/lib/common/disposable';
import { Event } from '@theia/core/lib/common/event';
import { nls } from '@theia/core/lib/common/nls';
import {
    isQaapOfficeAppName, isQaapOfficeContextRequest, isQaapOfficeDocumentNotice, isQaapOfficePickRequest, isQaapOfficeUnsavedNotice, QAAP_OFFICE_APPEARANCE, QAAP_OFFICE_CONTEXT_RESULT,
    QAAP_OFFICE_FORMATS, QAAP_OFFICE_MARKETPLACE, QAAP_OFFICE_PICK_AVAILABLE, QAAP_OFFICE_PICK_RESULT, QAAP_OFFICE_VIEWER_ID,
    type QaapOfficeContextRequest, type QaapOfficePickRequest, type QaapOfficePickResult,
} from '@theia/qaap-plugins/lib/common/qaap-office-apps';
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
 * The enabled plugin apps, keyed `<pluginId>/<appId>` like the desktop panel's plugin tabs. A failed listing reads as
 * no apps, so the mobile views menu shows no plugin rows instead of failing.
 */
export async function listQaapWorkHubPluginApps(plugins: QaapWorkHubAuxPluginsHost): Promise<QaapWorkHubPluginApp[]> {
    let installed: readonly QaapInstalledPluginDTO[];
    try {
        installed = await plugins.listInstalled();
    } catch {
        return [];
    }
    return installed
        .filter(plugin => plugin.enabled)
        .flatMap(plugin => (plugin.apps ?? []).map(app => ({ ...app, key: `${plugin.id}/${app.id}`, plugin })));
}

/**
 * Each app owns its own sandboxed frame for the life of its tab. Switching tabs hides the
 * frame so the app keeps its in-memory state. Closing a tab or updating its plugin disposes it.
 */
export class QaapWorkHubAuxPluginView implements Disposable {
    readonly element = document.createElement('section');
    /** Tabs whose document has changes that are in no file. */
    protected readonly unsaved = new Set<string>();
    protected readonly onBeforeUnload = (event: BeforeUnloadEvent): void => {
        if (this.unsaved.size) {
            event.preventDefault();
        }
    };
    protected readonly frames = new Map<string, { readonly sha: string; readonly content: HTMLElement; bridge?: Disposable }>();

    constructor(
        protected readonly host: QaapWorkHubAuxPluginsHost,
        protected readonly useOfficeSelection?: (request: QaapOfficeContextRequest) => boolean | Promise<boolean>,
        /** A spreadsheet app now shows this file: its tab takes the workbook's name. */
        protected readonly showWorkbookName?: (key: string, name: string | undefined) => void,
    ) {
        this.element.className = 'qaap-work-hub-aux-plugin';
        this.element.setAttribute('aria-label', nls.localize('qaap/workHubAuxPanel/pluginApp', 'Plugin app'));
        this.element.hidden = true;
        window.addEventListener('beforeunload', this.onBeforeUnload);
    }

    /** Whether closing this tab would lose a document that was never saved. */
    hasUnsaved(key: string): boolean {
        return this.unsaved.has(key);
    }

    reconcile(openApps: ReadonlyMap<string, QaapWorkHubPluginApp>): void {
        for (const [key, frame] of this.frames) {
            if (openApps.get(key)?.plugin.sha !== frame.sha) {
                frame.bridge?.dispose();
                frame.content.remove();
                this.frames.delete(key);
                this.unsaved.delete(key);
                this.showWorkbookName?.(key, undefined);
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
            const state = this.frames.get(app.key);
            const name = app.plugin.name;
            if (state && app.plugin.bundled && app.plugin.id === `${name}@${QAAP_OFFICE_MARKETPLACE}`
                && app.id === QAAP_OFFICE_VIEWER_ID && isQaapOfficeAppName(name)) {
                frame.dataset.qaapOfficeApp = name;
                state.bridge = this.connectOfficeFrame(frame, content, QAAP_OFFICE_FORMATS[name],
                    name === 'spreadsheets' ? file => this.showWorkbookName?.(app.key, file.replace(/\.xlsx$/i, '')) : undefined, unsaved => {
                        if (unsaved) {
                            this.unsaved.add(app.key);
                        } else {
                            this.unsaved.delete(app.key);
                        }
                    });
            }
        } catch {
            if (this.frames.get(app.key)?.content !== content) {
                return;
            }
            status.textContent = nls.localize('qaap/workHubAuxPanel/pluginAppFailed', 'The app could not be opened.');
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'qaap-work-hub-aux-panel-launcher-open';
            retry.textContent = nls.localize('qaap/workHubAuxPanel/pluginAppRetry', 'Try again');
            retry.addEventListener('click', () => { void this.loadApp(app, content); }, { once: true });
            content.append(retry);
        }
    }

    protected connectOfficeFrame(frame: HTMLIFrameElement, content: HTMLElement, extension: string, showName?: (file: string) => void,
        setUnsaved?: (unsaved: boolean) => void): Disposable {
        const handles = new Map<number, FileSystemFileHandle>();
        const topWindow = window as Window & {
            showOpenFilePicker?(options: { types: { accept: Record<string, string[]> }[] }): Promise<FileSystemFileHandle[]>;
        };
        // An embedded workbench may expose the API even though it cannot open the native dialog.
        const supportsNativePicker = window === window.top && window.isSecureContext && typeof topWindow.showOpenFilePicker === 'function';
        const syncAppearance = (): void => {
            const scheme = document.body.dataset.theiaThemeMode;
            frame.contentWindow?.postMessage({ type: QAAP_OFFICE_APPEARANCE, scheme }, '*');
        };
        const appearance = new MutationObserver(syncAppearance);
        const initializeFrame = (): void => {
            syncAppearance();
            appearance.observe(document.body, { attributes: true, attributeFilter: ['data-theia-theme-mode'] });
            if (supportsNativePicker) {
                frame.contentWindow?.postMessage({ type: QAAP_OFFICE_PICK_AVAILABLE }, '*');
            }
        };
        frame.addEventListener('load', initializeFrame, { once: true });
        let nextHandle = 0;
        let picking = false;
        let submitting = false;
        const pick = async ({ requestId, handle: id }: QaapOfficePickRequest): Promise<QaapOfficePickResult> => {
            const result = { type: QAAP_OFFICE_PICK_RESULT, requestId } as const;
            picking = true;
            try {
                let handle = id === undefined ? undefined : handles.get(id);
                if (!handle) {
                    [handle] = await topWindow.showOpenFilePicker?.({ types: [{ accept: { 'application/octet-stream': [extension] } }] }) ?? [];
                }
                if (!handle) {
                    return { ...result, status: 'fallback' };
                }
                const file = await handle.getFile();
                const key = id !== undefined && handles.has(id) ? id : ++nextHandle;
                handles.set(key, handle);
                if (handles.size > 12) {
                    handles.delete(handles.keys().next().value!);
                }
                return { ...result, status: 'opened', file, handle: key };
            } catch (error) {
                return { ...result, status: error instanceof DOMException && error.name === 'AbortError' ? 'cancelled' : 'fallback' };
            } finally {
                picking = false;
            }
        };
        const listener = async (event: MessageEvent): Promise<void> => {
            const source = frame.contentWindow;
            if (!source || event.source !== source || event.origin !== 'null' || !content.isConnected) {
                return;
            }
            if (showName && isQaapOfficeDocumentNotice(event.data)) {
                showName(event.data.name);
                return;
            }
            if (isQaapOfficeUnsavedNotice(event.data)) {
                setUnsaved?.(event.data.unsaved);
                return;
            }
            const visible = !content.hidden && !this.element.hidden && this.element.getClientRects().length > 0;
            if (isQaapOfficePickRequest(event.data)) {
                const request = event.data;
                const reply = (result: QaapOfficePickResult): void => source.postMessage(result, '*');
                const response = { type: QAAP_OFFICE_PICK_RESULT, requestId: request.requestId } as const;
                if (!visible || !supportsNativePicker || picking || !navigator.userActivation?.isActive) {
                    reply({ ...response, status: 'fallback' });
                    return;
                }
                try {
                    reply(await pick(request));
                } catch {
                    reply({ ...response, status: 'fallback' });
                }
                return;
            }
            if (!visible || submitting || !isQaapOfficeContextRequest(event.data)) {
                return;
            }
            const request = event.data;
            submitting = true;
            let ok = false;
            try {
                ok = await this.useOfficeSelection?.(request) === true;
            } finally {
                submitting = false;
                source.postMessage({ type: QAAP_OFFICE_CONTEXT_RESULT, id: request.id, ok }, '*');
            }
        };
        const receive = (event: MessageEvent): void => { void listener(event).catch(() => undefined); };
        window.addEventListener('message', receive);
        return Disposable.create(() => {
            appearance.disconnect();
            frame.removeEventListener('load', initializeFrame);
            window.removeEventListener('message', receive);
        });
    }

    dispose(): void {
        window.removeEventListener('beforeunload', this.onBeforeUnload);
        this.reconcile(new Map());
    }
}
