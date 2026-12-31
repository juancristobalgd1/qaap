// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { ModelSnapshotStoreImpl } from '@theia/ai-core/lib/node/model-snapshot-store';
import { DiscoveredModel } from '@theia/ai-core/lib/common/model-discovery-status';
import { isQaapHostedRuntime } from './qaap-docker-control-plane';
import { QaapWebsocketAuthRegistry } from './qaap-websocket-auth-registry';

/**
 * Theia caches the models a provider key can reach in one file per provider. That list belongs to the key (it can
 * name private fine-tuned models), so each user gets their own files, and a hosted backend that cannot tell who
 * is calling neither reads nor writes any.
 */
@injectable()
export class QaapModelSnapshotStore extends ModelSnapshotStoreImpl {

    @inject(QaapWebsocketAuthRegistry)
    protected readonly authRegistry: QaapWebsocketAuthRegistry;

    override async read(fileName: string): Promise<DiscoveredModel[] | undefined> {
        const scoped = this.scopedFileName(fileName);
        return scoped ? super.read(scoped) : undefined;
    }

    override async write(fileName: string, models: DiscoveredModel[]): Promise<void> {
        const scoped = this.scopedFileName(fileName);
        if (scoped) {
            await super.write(scoped, models);
        }
    }

    protected scopedFileName(fileName: string): string | undefined {
        const owner = this.authRegistry.getCurrentLogin()?.trim().toLowerCase();
        if (owner) {
            return `${Buffer.from(owner).toString('hex')}-${fileName}`;
        }
        return isQaapHostedRuntime(process.env) ? undefined : fileName;
    }
}
