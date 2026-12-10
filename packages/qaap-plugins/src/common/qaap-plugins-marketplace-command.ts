// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Command that opens the plugin marketplace dialog. Other packages (composer "+" menu, Work Hub views launcher) reach
 * the dialog only through this id: they check `isEnabled` (true only while the backend has the plugin API) and
 * `executeCommand` it. Keep the literal in sync with the copies in `qaap-composer` and `qaap-work-hub`.
 */
export const QAAP_PLUGINS_OPEN_MARKETPLACE_COMMAND_ID = 'qaap.plugins.openMarketplace';

/** Optional argument of {@link QAAP_PLUGINS_OPEN_MARKETPLACE_COMMAND_ID}: the view to open first. */
export interface QaapPluginsOpenMarketplaceArgs {
    readonly view?: 'browse' | 'manage';
}
