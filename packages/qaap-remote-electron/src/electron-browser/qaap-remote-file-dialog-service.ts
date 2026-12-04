// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { MaybeArray } from '@theia/core/lib/common/types';
import URI from '@theia/core/lib/common/uri';
import { injectable } from '@theia/core/shared/inversify';
import { DefaultFileDialogService, OpenFileDialogProps, SaveFileDialogProps } from '@theia/filesystem/lib/browser/file-dialog';
import { ElectronFileDialogService } from '@theia/filesystem/lib/electron-browser/file-dialog/electron-file-dialog-service';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { isQaapSshRemoteWindow } from '@theia/qaap-shared-core/lib/browser/qaap-ssh-remote-window';

/**
 * The desktop app opens the operating system's file dialog, which browses the disk of THIS computer. In the window
 * of an SSH server the file system is the server's, so that dialog would return paths the server does not have.
 * There the dialog is Theia's own tree dialog, which lists the files of the backend that serves the window, i.e.
 * the server. Everywhere else (the local desktop window) nothing changes.
 */
@injectable()
export class QaapRemoteFileDialogService extends ElectronFileDialogService {

    /** `true` when the dialogs must browse the server; a method so the tests can decide without a URL. */
    protected usesServerFileSystem(): boolean {
        return isQaapSshRemoteWindow();
    }

    override async showOpenDialog(props: OpenFileDialogProps & { canSelectMany: true }, folder?: FileStat): Promise<MaybeArray<URI> | undefined>;
    override async showOpenDialog(props: OpenFileDialogProps, folder?: FileStat): Promise<URI | undefined>;
    override async showOpenDialog(props: OpenFileDialogProps, folder?: FileStat): Promise<MaybeArray<URI> | undefined> {
        if (this.usesServerFileSystem()) {
            return DefaultFileDialogService.prototype.showOpenDialog.call(this, props, folder);
        }
        return super.showOpenDialog(props, folder);
    }

    override async showSaveDialog(props: SaveFileDialogProps, folder?: FileStat): Promise<URI | undefined> {
        if (this.usesServerFileSystem()) {
            return DefaultFileDialogService.prototype.showSaveDialog.call(this, props, folder);
        }
        return super.showSaveDialog(props, folder);
    }
}
