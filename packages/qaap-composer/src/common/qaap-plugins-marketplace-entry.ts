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

export interface QaapPluginsMarketplaceEntry {
    /** `true` while the backend serves the plugin API (the flag is on). Synchronous. */
    isEnabled(): boolean;
    /** Opens the marketplace dialog on the browse or the manage view. */
    open(view?: 'browse' | 'manage'): void;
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
