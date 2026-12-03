// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import '../../src/electron-browser/style/qaap-remote-ssh-dialog.css';

import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging/ws-connection-provider';
import { PreferenceContribution } from '@theia/core/lib/common/preferences/preference-schema';
import { ContainerModule } from '@theia/core/shared/inversify';
import { RemoteSSHContribution } from '@theia/remote/lib/electron-browser/remote-ssh-contribution';
import { ElectronLocalWebSocketConnectionSource } from '@theia/core/lib/electron-browser/messaging/electron-local-ws-connection-source';
import { QaapElectronLocalWebSocketConnectionSource } from './qaap-electron-local-ws-connection-source';
import { QAAP_REMOTE_SSH_PROMPT_PATH } from '../common/qaap-remote-ssh-prompts';
import { QaapRemoteSshPreferenceContribution } from '../common/qaap-remote-ssh-preferences';
import { QaapRemoteSSHContribution } from './qaap-remote-ssh-contribution';
import { QaapRemoteAddProjectContribution } from './qaap-remote-add-project-contribution';
import { ElectronFileDialogService } from '@theia/filesystem/lib/electron-browser/file-dialog/electron-file-dialog-service';
import { QaapRemoteFileDialogService } from './qaap-remote-file-dialog-service';
import { QaapRemoteHomeWorkspaceContribution } from './qaap-remote-home-workspace-contribution';
import { QaapRemoteOpenFolderService } from './qaap-remote-open-folder-service';
import { QaapRemoteServerPicker } from './qaap-remote-server-picker';
import { QaapRemoteSshPromptService } from './qaap-remote-ssh-prompt-service';

export default new ContainerModule((bind, _unbind, _isBound, rebind) => {
    bind(PreferenceContribution).toConstantValue(QaapRemoteSshPreferenceContribution);

    // A remote window reaches the desktop app's local backend over a WebSocket only (the cookie-less polling is refused).
    rebind(ElectronLocalWebSocketConnectionSource).to(QaapElectronLocalWebSocketConnectionSource).inSingletonScope();

    // Same contribution as upstream's (`RemoteRegistryContribution` points at it), plus connecting to a given host.
    rebind(RemoteSSHContribution).to(QaapRemoteSSHContribution).inSingletonScope();
    bind(QaapRemoteSSHContribution).toService(RemoteSSHContribution);

    // The backend asks the frontend (host key, passphrase) while it connects; the dialog answers inside itself.
    bind(QaapRemoteSshPromptService).toSelf().inSingletonScope().onActivation(({ container }, service) => {
        WebSocketConnectionProvider.createHandler(container, QAAP_REMOTE_SSH_PROMPT_PATH, service.client);
        return service;
    });
    // Instantiated at start (no contribution method needed) so the handler is in place before any connection.
    bind(FrontendApplicationContribution).toService(QaapRemoteSshPromptService);

    // In the window of an SSH server the file dialogs browse the server, not the Mac (the native dialog is the Mac's).
    rebind(ElectronFileDialogService).to(QaapRemoteFileDialogService).inSingletonScope();

    bind(QaapRemoteOpenFolderService).toSelf().inSingletonScope();
    bind(QaapRemoteHomeWorkspaceContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapRemoteHomeWorkspaceContribution);

    bind(QaapRemoteServerPicker).toSelf().inSingletonScope();
    bind(QaapRemoteAddProjectContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(QaapRemoteAddProjectContribution);
});
