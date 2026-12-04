// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { interfaces } from '@theia/core/shared/inversify';
import { WebSocketConnectionProvider } from '@theia/core/lib/browser/messaging/ws-connection-provider';
import { FileServiceContribution } from '@theia/filesystem/lib/browser/file-service';
import { LocalRemoteFileSystemContribution } from '@theia/remote/lib/electron-browser/local-backend-services';
import { UserStorageContribution } from '@theia/userstorage/lib/browser/user-storage-contribution';
import { WorkspaceServer, workspacePath } from '@theia/workspace/lib/common/workspace-protocol';

/**
 * What the window of an SSH server takes from the desktop's local backend: Theia's own remote window also reads the Mac's
 * settings and file system and its recent folders through it, but the window's JavaScript comes from the server, and the
 * local backend only serves it the services in `QAAP_REMOTE_WINDOW_ALLOWED_SERVICE_PATHS`. Each of those is rebound here
 * to the server's own backend, so the window never asks for what it would be refused:
 *
 * - user storage (`settings.json`, `keymaps.json`, ...) is the server's `~/.theia`, as in a window that is not remote;
 * - the `localfile:` file system (the Mac's files in the SSH window) is not registered;
 * - the recent folders are the server's.
 *
 * Applies only to an SSH window (`localPort` in its address); the desktop's own windows are not touched.
 */
export namespace QaapRemoteWindowLocalServices {

    export function bindForRemoteWindow(isBound: interfaces.IsBound, rebind: interfaces.Rebind): void {
        // Theia rebinds this to read the Mac's settings through the local backend; the plain class reads the backend's own.
        rebind(UserStorageContribution).toSelf().inSingletonScope();
        if (isBound(LocalRemoteFileSystemContribution)) {
            rebind<FileServiceContribution>(LocalRemoteFileSystemContribution).toConstantValue({ registerFileSystemProviders: () => undefined });
        }
        rebind(WorkspaceServer).toDynamicValue(ctx => WebSocketConnectionProvider.createProxy<WorkspaceServer>(ctx.container, workspacePath)).inSingletonScope();
    }
}
