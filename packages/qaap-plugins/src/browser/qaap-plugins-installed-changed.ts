// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Emitter, Event } from '@theia/core/lib/common/event';

const installedChangedEmitter = new Emitter<void>();

/**
 * Fires after the page installs, uninstalls, updates or enables a plugin, so lists elsewhere (the Work Hub's
 * "Plugins" section and plugin tabs) reload. Module state: one event for the browser app.
 */
export const onDidChangeQaapPluginsInstalled: Event<void> = installedChangedEmitter.event;

export function fireQaapPluginsInstalledChanged(): void {
    installedChangedEmitter.fire();
}
