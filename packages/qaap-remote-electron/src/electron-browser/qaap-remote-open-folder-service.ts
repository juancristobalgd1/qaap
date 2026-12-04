// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { nls } from '@theia/core';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import URI from '@theia/core/lib/common/uri';
import { inject, injectable } from '@theia/core/shared/inversify';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { MobileProjectsService } from '@theia/qaap-shared-core/lib/browser/mobile-projects-service';

/**
 * Opens folders of the SSH server in the window that is connected to it. The window is served by the backend
 * running on the server, so everything Theia resolves here (the file dialog, the workspace, the file tree, the
 * terminals) is the server's. Opening a folder goes through the same registration and open path as the desktop
 * app's "Open local project" (`MobileProjectsService`), so it yields one sidebar card and the usual reload.
 */
@injectable()
export class QaapRemoteOpenFolderService {

    @inject(MobileProjectsService)
    protected readonly projectsService: MobileProjectsService;

    @inject(EnvVariablesServer)
    protected readonly envVariables: EnvVariablesServer;

    /** The server's home directory, where the folder dialog starts; `undefined` when the backend cannot tell. */
    async getServerHome(): Promise<URI | undefined> {
        try {
            return new URI(await this.envVariables.getHomeDirUri());
        } catch (error) {
            console.warn('[qaap-remote] could not read the home directory of the server', error);
            return undefined;
        }
    }

    /**
     * "Open folder…": the user picks a folder of the server with Theia's dialog, which starts in the server's
     * home, and it becomes this window's project. Resolves `true` when a folder was chosen and is being opened.
     */
    async openFolder(): Promise<boolean> {
        try {
            const home = await this.getServerHome();
            const start = home ? await this.resolveFolder(home) : undefined;
            const selected = await this.projectsService.fileDialogService.showOpenDialog({
                title: nls.localize('qaap/remote/ssh/openFolderTitle', 'Open folder'),
                canSelectFiles: false,
                canSelectFolders: true,
                canSelectMany: false,
            }, start);
            const folder = Array.isArray(selected) ? selected[0] : selected;
            if (!folder) {
                return false;
            }
            this.projectsService.registerLocalWorkspaceProject(folder.displayName, folder);
            return await this.projectsService.openWorkspaceUri(folder);
        } catch (error) {
            await this.projectsService.messageService.error(error instanceof Error ? error.message : String(error));
            return false;
        }
    }

    /**
     * Opens the server's home as the window's workspace when it has none, so the window lands in the Work Hub with
     * a chat, a terminal that starts in the home and a file tree instead of an empty page. A no-op when a folder
     * is already open. Resolves `true` when it asked the window to reload into the home.
     */
    async openHomeWhenNoFolder(): Promise<boolean> {
        const workspaceService = this.projectsService.workspaceService;
        await workspaceService.ready;
        if (workspaceService.opened) {
            return false;
        }
        const home = await this.getServerHome();
        if (!home || !await this.resolveFolder(home)) {
            return false;
        }
        workspaceService.open(home, { preserveWindow: true });
        return true;
    }

    protected async resolveFolder(uri: URI): Promise<FileStat | undefined> {
        try {
            const stat = await this.projectsService.fileService.resolve(uri);
            return stat.isDirectory ? stat : undefined;
        } catch {
            return undefined;
        }
    }
}
