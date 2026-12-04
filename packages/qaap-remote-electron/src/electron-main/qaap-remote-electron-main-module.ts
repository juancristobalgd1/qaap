// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ContainerModule } from '@theia/core/shared/inversify';
import { TheiaMainApi } from '@theia/core/lib/electron-main/electron-api-main';
import { ElectronMainApplicationContribution } from '@theia/core/lib/electron-main/electron-main-application';
import { ElectronMessagingContribution } from '@theia/core/lib/electron-main/messaging/electron-messaging-contribution';
import { TheiaElectronWindow } from '@theia/core/lib/electron-main/theia-electron-window';
import { ElectronApi } from '@theia/filesystem/lib/electron-main/electron-api-main';
import { QaapRemoteWindowContentsPolicy } from './qaap-remote-window-contents-policy';
import { QaapRemoteWindowIpcGuard } from './qaap-remote-window-ipc-guard';
import { QaapRemoteWindowIpcPolicy } from './qaap-remote-window-ipc-policy';
import { QaapRemoteWindowSystemOpener } from './qaap-remote-window-system-opener';
import { QaapElectronFilesystemApi, QaapTheiaMainApi } from './qaap-remote-electron-main-api';
import { QaapElectronMessagingContribution } from './qaap-remote-electron-messaging-contribution';
import { QaapRemoteElectronWindow } from './qaap-remote-electron-window';

/**
 * Electron main process: confines the window of an SSH server, whose JavaScript the server wrote, to the window chrome. Theia's preload gives
 * every window the same IPC (the security token, the clipboard, opening addresses with the system, reloading onto any URL, every service of the
 * main process); the classes below put the rules of `QaapRemoteWindowIpcPolicy` in front of each of those, and leave the desktop's own window as it was.
 * `QaapRemoteWindowContentsPolicy` does the same for what the page can do without IPC: permissions, frame navigation and `window.open`.
 */
export default new ContainerModule((bind, _unbind, isBound, rebind) => {
    bind(QaapRemoteWindowIpcPolicy).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(QaapRemoteWindowIpcPolicy);
    bind(QaapRemoteWindowSystemOpener).toSelf().inSingletonScope();
    bind(QaapRemoteWindowIpcGuard).toSelf().inSingletonScope();
    // Permissions of the session and the rules for navigation and `window.open`. The latter are applied by `QaapElectronMainApplication` (`@theia/qaap-product`), the
    // subclass of the application that Qaap binds: a second subclass here would replace it.
    bind(QaapRemoteWindowContentsPolicy).toSelf().inSingletonScope();
    bind(ElectronMainApplicationContribution).toService(QaapRemoteWindowContentsPolicy);

    // Core binds these before any extension loads; a missing binding is a broken application, so `rebind` is allowed to throw.
    rebind(TheiaMainApi).to(QaapTheiaMainApi).inSingletonScope();
    rebind(ElectronMessagingContribution).to(QaapElectronMessagingContribution).inSingletonScope();
    rebind(TheiaElectronWindow).to(QaapRemoteElectronWindow);

    // `@theia/filesystem` is a dependency of this package, so its module is loaded first. If it ever were not, the native dialogs would be
    // open to an SSH window: say so in the log rather than start silently unprotected.
    if (isBound(ElectronApi)) {
        rebind(ElectronApi).to(QaapElectronFilesystemApi).inSingletonScope();
    } else {
        console.error('[qaap-remote] The native file dialogs are not bound yet: a window of an SSH server could open them.');
    }
});
