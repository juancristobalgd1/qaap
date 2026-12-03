// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { QaapRemoteHostKeyPolicy } from './qaap-remote-host-key';
import { QaapRemoteSshHostValidator } from './qaap-remote-ssh-host-validator';
import { QaapRemoteSshKeyService } from './qaap-remote-ssh-key-service';
import { QaapRemoteSshRegistry } from './qaap-remote-ssh-registry';

/**
 * Creates the registry on first use. The feature is off by default, and a registry opens its SQLite file when it is
 * built: nothing may touch `~/.qaap/remote-ssh.sqlite` on a process that never serves the feature.
 */
@injectable()
export class QaapRemoteSshRegistryProvider {

    @inject(QaapRemoteSshHostValidator)
    protected readonly validator: QaapRemoteSshHostValidator;

    @inject(QaapRemoteSshKeyService)
    protected readonly keys: QaapRemoteSshKeyService;

    @inject(QaapRemoteHostKeyPolicy)
    protected readonly policy: QaapRemoteHostKeyPolicy;

    protected registry: QaapRemoteSshRegistry | undefined;

    get(): QaapRemoteSshRegistry {
        this.registry ??= new QaapRemoteSshRegistry({ validator: this.validator, keys: this.keys, policy: this.policy });
        return this.registry;
    }
}
