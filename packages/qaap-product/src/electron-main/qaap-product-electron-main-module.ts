// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as os from 'os';
import * as path from 'path';
import { app, safeStorage, shell } from 'electron';
import { ContainerModule } from '@theia/core/shared/inversify';
import { RpcConnectionHandler } from '@theia/core/lib/common/messaging/proxy-factory';
import { ElectronMainApplication, ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { TheiaElectronWindow } from '@theia/core/lib/electron-main/theia-electron-window';
import { ElectronConnectionHandler } from '@theia/core/lib/electron-main/messaging/electron-connection-handler';
import {
    QAAP_NATIVE_BROWSER_SERVICE_PATH,
    type QaapNativeBrowserClient,
} from '@theia/qaap-adapters/lib/common/qaap-native-browser-protocol';
import { QAAP_CLOUD_LINK_SERVICE_PATH } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-protocol';
import { QAAP_DESKTOP_SETTINGS_SERVICE_PATH } from '@theia/qaap-adapters/lib/common/qaap-desktop-settings-protocol';
import { QaapCloudLinkEnvironment, QaapCloudLinkMainService } from './qaap-cloud-link-main-service';
import { QaapCloudHandoffMainBridge } from './qaap-cloud-handoff-main-bridge';
import { QaapCloudHandoffPowerMonitor } from './qaap-cloud-handoff-power-monitor';
import { QaapDesktopBackground } from './qaap-desktop-background';
import { QaapDesktopCaffeinate } from './qaap-desktop-caffeinate';
import { QaapDesktopElectronWindow } from './qaap-desktop-electron-window';
import { QaapDesktopSettingsMainService } from './qaap-desktop-settings-main-service';
import { QaapDesktopSettingsFile, QaapDesktopSettingsStore } from './qaap-desktop-settings-store';
import { QaapElectronMainApplication } from './qaap-electron-main-application';
import { QaapDesktopUpdater } from './qaap-desktop-updater';
import { QaapNativeBrowserMainService } from './qaap-native-browser-main-service';
import { applyQaapPackagedRuntimeEnvironment } from './qaap-packaged-runtime-environment';

// An installed build has no dev launcher to set the desktop runtime and the bundled plugins. This runs when the
// module loads, before the backend process is forked from this one, so the backend inherits the variables.
applyQaapPackagedRuntimeEnvironment({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, env: process.env });

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    rebind(ElectronMainApplication).to(QaapElectronMainApplication).inSingletonScope();
    bind(QaapDesktopUpdater).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(QaapDesktopUpdater);
    bind(QaapNativeBrowserMainService).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(QaapNativeBrowserMainService);
    bind(ElectronConnectionHandler).toDynamicValue(context =>
        new RpcConnectionHandler<QaapNativeBrowserClient>(QAAP_NATIVE_BROWSER_SERVICE_PATH, client => {
            const service = context.container.get(QaapNativeBrowserMainService);
            service.setClient(client);
            return service;
        })
    ).inSingletonScope();
    // Desktop ↔ cloud handoff, step 1: the link to the user's Qaaq cloud account (QAAP_CLOUD_HANDOFF). The token
    // never leaves this process: the renderer only drives the flow and reads the status.
    bind(QaapCloudLinkEnvironment).toDynamicValue((): QaapCloudLinkEnvironment => ({
        env: process.env,
        safeStorage,
        tokenFilePath: path.join(app.getPath('userData'), 'qaap-cloud-link.bin'),
        hostName: () => os.hostname(),
        openExternal: url => shell.openExternal(url),
    })).inSingletonScope();
    bind(QaapCloudLinkMainService).toSelf().inSingletonScope();
    // Step 3: the desktop backend sends handoff transfers through this process (the token stays here).
    bind(QaapCloudHandoffMainBridge).toSelf().inSingletonScope();
    // Automatic handoff: forwards sleep / wake to the backend (QAAP_CLOUD_HANDOFF) and keeps the app awake during a transfer.
    bind(QaapCloudHandoffPowerMonitor).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(QaapCloudHandoffPowerMonitor);
    // Desktop options of Settings → General (caffeinate while agents run, restart on update), kept in userData.
    bind(QaapDesktopSettingsFile).toDynamicValue((): QaapDesktopSettingsFile => ({
        // Read when it is used: the application asks for the settings before `--electronUserData` has moved this directory.
        get filePath(): string { return path.join(app.getPath('userData'), 'qaap-desktop-settings.json'); },
    })).inSingletonScope();
    bind(QaapDesktopSettingsStore).toSelf().inSingletonScope();
    bind(QaapDesktopSettingsMainService).toSelf().inSingletonScope();
    bind(QaapDesktopBackground).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(QaapDesktopBackground);
    // Over the window of `@theia/qaap-remote-electron`, a dependency of this package, so its module is loaded first.
    rebind(TheiaElectronWindow).to(QaapDesktopElectronWindow);
    bind(QaapDesktopCaffeinate).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(QaapDesktopCaffeinate);
    bind(ElectronConnectionHandler).toDynamicValue(context =>
        new RpcConnectionHandler(QAAP_DESKTOP_SETTINGS_SERVICE_PATH, () => context.container.get(QaapDesktopSettingsMainService))
    ).inSingletonScope();
    bind(ElectronConnectionHandler).toDynamicValue(context =>
        new RpcConnectionHandler(QAAP_CLOUD_LINK_SERVICE_PATH, () => context.container.get(QaapCloudLinkMainService))
    ).inSingletonScope();
});
