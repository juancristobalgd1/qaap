// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * How the composer and the Work Hub views reach the plugin marketplace without importing `qaap-plugins`. The command
 * id is the contract; `qaap-work-hub` registers this entry at startup (it knows the command registry), and it reports
 * `isEnabled` only while the backend serves the plugin API. With no entry registered, every plugin entry point is hidden.
 */
export const QAAP_PLUGINS_MARKETPLACE_COMMAND_ID = 'qaap.plugins.openMarketplace';

/** A marketplace plugin as the composer's "+" menu lists it; display data only. */
export interface QaapComposerPlugin {
    /** `<pluginName>@<marketplaceName>`: what a message forwards as a plugin id. */
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly iconUrl?: string;
    readonly installed: boolean;
    /** Only meaningful when `installed`. An installed, enabled plugin attaches at once; any other needs `tryPlugin` first. */
    readonly enabled: boolean;
}

export interface QaapPluginsMarketplaceEntry {
    /** `true` while the backend serves the plugin API (the flag is on). Synchronous. */
    isEnabled(): boolean;
    /** Opens the marketplace dialog on the browse or the manage view. */
    open(view?: 'browse' | 'manage'): void;
    /**
     * The marketplace catalog merged with the installed plugins (installed first), for the "+" menu's Plugins submenu.
     * Without it the menu's Plugins item opens the marketplace directly. Rejects when the plugin API is unreachable.
     */
    listPlugins?(): Promise<readonly QaapComposerPlugin[]>;
    /**
     * The marketplace's "Try plugin" step: installs and/or enables the plugin. Rejects with a user-facing message;
     * the caller then attaches the plugin to its message.
     */
    tryPlugin?(id: string): Promise<void>;
    /** The plugin icon element the marketplace uses (generic glyph when `iconUrl` is missing or fails to load). */
    createPluginIcon?(iconUrl: string | undefined, className: string): HTMLElement;
}

let registered: QaapPluginsMarketplaceEntry | undefined;

/** Registered by `qaap-work-hub` at startup; pass `undefined` to unregister. */
export function setQaapPluginsMarketplaceEntry(entry: QaapPluginsMarketplaceEntry | undefined): void {
    registered = entry;
}

/** The registered entry, or `undefined` when nothing registered one. */
export function getQaapPluginsMarketplaceEntry(): QaapPluginsMarketplaceEntry | undefined {
    return registered;
}

/** `true` only when an entry is registered and the plugin API is on. */
export function isQaapPluginsMarketplaceEnabled(): boolean {
    return registered?.isEnabled() === true;
}
