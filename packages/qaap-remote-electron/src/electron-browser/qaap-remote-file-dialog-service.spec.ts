// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import URI from '@theia/core/lib/common/uri';
import { DefaultFileDialogService } from '@theia/filesystem/lib/browser/file-dialog';
import { ElectronFileDialogService } from '@theia/filesystem/lib/electron-browser/file-dialog/electron-file-dialog-service';
import { expect } from 'chai';
import * as sinon from 'sinon';
import { QaapRemoteFileDialogService } from './qaap-remote-file-dialog-service';

disableImportJSDOM();

describe('qaap remote file dialog service', () => {

    const sandbox = sinon.createSandbox();
    afterEach(() => sandbox.restore());

    function createService(serverFileSystem: boolean): QaapRemoteFileDialogService {
        const service = new QaapRemoteFileDialogService();
        Object.assign(service, { usesServerFileSystem: () => serverFileSystem });
        return service;
    }

    it('browses the server with Theia\'s own dialog in the window of an SSH server', async () => {
        const theiaDialog = sandbox.stub(DefaultFileDialogService.prototype, 'showOpenDialog').resolves(new URI('file:///srv/app'));
        const nativeDialog = sandbox.stub(ElectronFileDialogService.prototype, 'showOpenDialog').resolves(new URI('file:///Users/me/app'));
        const result = await createService(true).showOpenDialog({ title: 'Open folder', canSelectFolders: true });
        expect(result?.toString()).to.equal('file:///srv/app');
        expect(theiaDialog.calledOnce).to.equal(true);
        expect(nativeDialog.called).to.equal(false);
    });

    it('browses the server when saving too', async () => {
        const theiaDialog = sandbox.stub(DefaultFileDialogService.prototype, 'showSaveDialog').resolves(new URI('file:///srv/a.txt'));
        const nativeDialog = sandbox.stub(ElectronFileDialogService.prototype, 'showSaveDialog').resolves(undefined);
        await createService(true).showSaveDialog({ title: 'Save' });
        expect(theiaDialog.calledOnce).to.equal(true);
        expect(nativeDialog.called).to.equal(false);
    });

    it('keeps the desktop dialog in the local window', async () => {
        const theiaDialog = sandbox.stub(DefaultFileDialogService.prototype, 'showOpenDialog').resolves(undefined);
        const nativeDialog = sandbox.stub(ElectronFileDialogService.prototype, 'showOpenDialog').resolves(new URI('file:///Users/me/app'));
        const result = await createService(false).showOpenDialog({ title: 'Open', canSelectFolders: true });
        expect(result?.toString()).to.equal('file:///Users/me/app');
        expect(nativeDialog.calledOnce).to.equal(true);
        expect(theiaDialog.called).to.equal(false);
    });
});
