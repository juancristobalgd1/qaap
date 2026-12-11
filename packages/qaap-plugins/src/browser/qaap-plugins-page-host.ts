/**
 * A center surface that can show the marketplace page: the Work Hub's panels each register one. The page mounts into
 * the first host that resolves an element, so a hidden panel or the IDE chat (which resolves none) is skipped.
 */
import type { QaapPluginComposerSelection } from '../common/qaap-plugin-types';

export interface QaapPluginsPageHost {
    /** The element the page mounts into, or `undefined` while this host is not on screen. */
    resolveMount(): HTMLElement | undefined;
    /** Called when the page shows or hides in this host, so the host can mark its sidebar entry and hide its other pages. */
    onDidChangeVisibility(visible: boolean): void;
    /** Return to the host's active chat with a plugin selected on its draft. */
    tryPlugin?(selection: QaapPluginComposerSelection): boolean;
    openPluginApp?(pluginId: string, appId: string): Promise<boolean>;
}

/** What other packages need from the page: whether it is on screen, and how to take it off. */
export interface QaapPluginsPageController {
    isVisible(): boolean;
    hide(): void;
}

const hosts: QaapPluginsPageHost[] = [];
let controller: QaapPluginsPageController | undefined;

/** Registers a host; the returned function unregisters it. */
export function addQaapPluginsPageHost(host: QaapPluginsPageHost): () => void {
    hosts.push(host);
    return () => {
        const index = hosts.indexOf(host);
        if (index >= 0) {
            hosts.splice(index, 1);
        }
    };
}

/** The hosts in registration order. */
export function getQaapPluginsPageHosts(): readonly QaapPluginsPageHost[] {
    return hosts;
}

/** Registered by the page's command contribution at startup. */
export function setQaapPluginsPageController(value: QaapPluginsPageController | undefined): void {
    controller = value;
}

export function getQaapPluginsPageController(): QaapPluginsPageController | undefined {
    return controller;
}
