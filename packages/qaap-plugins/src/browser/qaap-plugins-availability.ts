// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { Emitter, Event } from '@theia/core/lib/common/event';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapPluginsClient } from './qaap-plugins-client';

/**
 * Whether the backend serves the plugin API (the `QAAP_PLUGINS` flag is on). Probed once per page when the app starts;
 * entry points check {@link isAvailable} (synchronous, `false` until the probe answers) and hide themselves otherwise.
 */
@injectable()
export class QaapPluginsAvailability implements FrontendApplicationContribution {

    @inject(QaapPluginsClient)
    protected readonly client: QaapPluginsClient;

    protected available = false;
    protected probing: Promise<boolean> | undefined;

    protected readonly onDidChangeEmitter = new Emitter<boolean>();
    /** Fires with the new value when the probe changes it. */
    readonly onDidChange: Event<boolean> = this.onDidChangeEmitter.event;

    onStart(): void {
        void this.probe();
    }

    /** `true` only after a probe found the routes. */
    isAvailable(): boolean {
        return this.available;
    }

    /** Probes the backend once; concurrent and later calls share the answer. Never rejects. */
    probe(): Promise<boolean> {
        this.probing ??= this.client.probeAvailable().then(value => {
            if (value !== this.available) {
                this.available = value;
                this.onDidChangeEmitter.fire(value);
            }
            return value;
        });
        return this.probing;
    }

    /** Resolves with the probe's answer. */
    get ready(): Promise<boolean> {
        return this.probe();
    }
}
