// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { Container } from '@theia/core/shared/inversify';
import { FileSystemProvider } from '@theia/filesystem/lib/common/files';
import { EnvironmentUtils } from '@theia/core/lib/node/environment-utils';
import { WebsocketFrontendConnectionService } from '@theia/core/lib/node/messaging/websocket-frontend-connection-service';
import { HttpConnectionValidator } from '@theia/core/lib/node/hosting/browser-connection-token';
import { ModelSnapshotStore } from '@theia/ai-core/lib/node/model-snapshot-store';
import { FileDownloadEndpoint } from '@theia/filesystem/lib/node/download/file-download-endpoint';
import { NodeFileUploadService } from '@theia/filesystem/lib/node/upload/node-file-upload-service';
import { WorkspaceServer } from '@theia/workspace/lib/common';
import { DefaultWorkspaceServer } from '@theia/workspace/lib/node/default-workspace-server';
import { QaapDevicesEnablement } from '@theia/qaap-devices/lib/common/qaap-device-protocol';
import devicesBackendModule from '@theia/qaap-devices/lib/node/qaap-devices-backend-module';
import { QAAP_BUILTIN_DEVICES_PLUGIN_ID } from '@theia/qaap-plugins/lib/common/qaap-builtin-plugins';
import { QaapInstalledPluginsReader } from '@theia/qaap-plugins/lib/node/qaap-installed-plugins-reader';
import cloudWorkspaceBackendModule from './qaap-cloud-workspace-backend-module';
import { QaapDevicesPluginEnablement } from './qaap-devices-plugin-enablement';

describe('QaapDevicesPluginEnablement', () => {

    /** A reader that answers from a table of disabled owners; it records every question it is asked. */
    function readerDisabledFor(disabled: string[]): { reader: QaapInstalledPluginsReader; asked: string[] } {
        const asked: string[] = [];
        const reader = {
            isPluginEnabled: (owner: string | undefined, pluginId: string, defaultWhenUninstalled = false): boolean => {
                asked.push(`${owner}:${pluginId}:${defaultWhenUninstalled}`);
                return !(owner && disabled.includes(owner));
            },
        } as unknown as QaapInstalledPluginsReader;
        return { reader, asked };
    }

    it('reads the built-in devices plugin record of the owner, on when it is not installed', async () => {
        const { reader, asked } = readerDisabledFor(['bob']);
        const enablement = new QaapDevicesPluginEnablement();
        Object.assign(enablement, { plugins: reader });
        expect(await enablement.isEnabledFor('alice')).to.equal(true);
        expect(await enablement.isEnabledFor('bob')).to.equal(false);
        expect(asked).to.deep.equal([
            `alice:${QAAP_BUILTIN_DEVICES_PLUGIN_ID}:true`,
            `bob:${QAAP_BUILTIN_DEVICES_PLUGIN_ID}:true`,
        ]);
    });

    it('stays on without a plugin reader', async () => {
        const enablement = new QaapDevicesPluginEnablement();
        expect(await enablement.isEnabledFor('alice')).to.equal(true);
    });

    /**
     * The cloud workspace module rebinds some upstream services (core, workspace, filesystem), which must exist first;
     * the stand-ins are never resolved here.
     */
    function bindUpstreamRebindTargets(container: Container): void {
        container.bind(HttpConnectionValidator).toConstantValue({} as HttpConnectionValidator);
        container.bind(ModelSnapshotStore).toConstantValue({} as ModelSnapshotStore);
        container.bind(FileDownloadEndpoint).toConstantValue({} as FileDownloadEndpoint);
        container.bind(NodeFileUploadService).toConstantValue({} as NodeFileUploadService);
        container.bind(EnvironmentUtils).toConstantValue({} as EnvironmentUtils);
        container.bind(WebsocketFrontendConnectionService).toConstantValue({} as WebsocketFrontendConnectionService);
        container.bind(DefaultWorkspaceServer).toConstantValue({} as DefaultWorkspaceServer);
        container.bind(WorkspaceServer).toConstantValue({} as WorkspaceServer);
        container.bind(FileSystemProvider).toConstantValue({} as FileSystemProvider);
    }

    it('overrides the qaap-devices default when the cloud workspace module loads after it', async () => {
        const { reader } = readerDisabledFor(['bob']);
        const container = new Container();
        container.load(devicesBackendModule);
        bindUpstreamRebindTargets(container);
        container.load(cloudWorkspaceBackendModule);
        container.bind(QaapInstalledPluginsReader).toConstantValue(reader);
        const enablement = container.get<QaapDevicesEnablement>(QaapDevicesEnablement);
        expect(enablement).to.be.instanceOf(QaapDevicesPluginEnablement);
        expect(await enablement.isEnabledFor('bob')).to.equal(false);
    });

    it('overrides the qaap-devices default when the cloud workspace module loads before it', async () => {
        const { reader } = readerDisabledFor(['bob']);
        const container = new Container();
        bindUpstreamRebindTargets(container);
        container.load(cloudWorkspaceBackendModule);
        container.load(devicesBackendModule);
        container.bind(QaapInstalledPluginsReader).toConstantValue(reader);
        const enablement = container.get<QaapDevicesEnablement>(QaapDevicesEnablement);
        expect(enablement).to.be.instanceOf(QaapDevicesPluginEnablement);
        expect(await enablement.isEnabledFor('bob')).to.equal(false);
    });
});
