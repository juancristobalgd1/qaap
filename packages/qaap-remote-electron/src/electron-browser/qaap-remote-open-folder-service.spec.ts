// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import URI from '@theia/core/lib/common/uri';
import { expect } from 'chai';
import { QaapRemoteOpenFolderService } from './qaap-remote-open-folder-service';

disableImportJSDOM();

describe('qaap remote open folder service', () => {

    const home = new URI('file:///home/dev');

    interface Fixture {
        service: QaapRemoteOpenFolderService;
        dialogs: Array<{ title?: string; canSelectFolders?: boolean; start?: string }>;
        registered: string[];
        opened: string[];
        workspaceOpens: Array<{ uri: string; preserveWindow?: boolean }>;
        errors: string[];
    }

    function createFixture(options: { chosen?: URI; workspaceOpened?: boolean; homeIsFolder?: boolean } = {}): Fixture {
        const fixture: Fixture = {
            service: new QaapRemoteOpenFolderService(),
            dialogs: [], registered: [], opened: [], workspaceOpens: [], errors: []
        };
        Object.assign(fixture.service, {
            envVariables: { getHomeDirUri: async () => home.toString() },
            projectsService: {
                fileDialogService: {
                    showOpenDialog: async (props: { title?: string; canSelectFolders?: boolean }, start?: { resource: URI }) => {
                        fixture.dialogs.push({ title: props.title, canSelectFolders: props.canSelectFolders, start: start?.resource.toString() });
                        return options.chosen;
                    }
                },
                fileService: {
                    resolve: async (uri: URI) => ({ resource: uri, isDirectory: options.homeIsFolder !== false })
                },
                registerLocalWorkspaceProject: (_name: string, uri: URI) => { fixture.registered.push(uri.toString()); },
                openWorkspaceUri: async (uri: URI) => { fixture.opened.push(uri.toString()); return true; },
                messageService: { error: async (message: string) => { fixture.errors.push(message); } },
                workspaceService: {
                    ready: Promise.resolve(),
                    opened: options.workspaceOpened === true,
                    open: (uri: URI, input?: { preserveWindow?: boolean }) => { fixture.workspaceOpens.push({ uri: uri.toString(), preserveWindow: input?.preserveWindow }); }
                }
            }
        });
        return fixture;
    }

    describe('openFolder', () => {
        it('shows the folder dialog starting in the server home and opens the chosen folder as the project', async () => {
            const chosen = new URI('file:///home/dev/app');
            const fixture = createFixture({ chosen });
            expect(await fixture.service.openFolder()).to.equal(true);
            expect(fixture.dialogs).to.deep.equal([{ title: 'Open folder', canSelectFolders: true, start: home.toString() }]);
            expect(fixture.registered).to.deep.equal([chosen.toString()]);
            expect(fixture.opened).to.deep.equal([chosen.toString()]);
        });

        it('changes nothing when the dialog is cancelled', async () => {
            const fixture = createFixture();
            expect(await fixture.service.openFolder()).to.equal(false);
            expect(fixture.registered).to.deep.equal([]);
            expect(fixture.opened).to.deep.equal([]);
        });

        it('reports a failure to the user instead of throwing', async () => {
            const fixture = createFixture();
            Object.assign(fixture.service, { envVariables: { getHomeDirUri: async () => home.toString() } });
            (fixture.service as unknown as { projectsService: { fileDialogService: unknown } }).projectsService.fileDialogService = {
                showOpenDialog: async () => { throw new Error('no access'); }
            };
            expect(await fixture.service.openFolder()).to.equal(false);
            expect(fixture.errors).to.deep.equal(['no access']);
        });
    });

    describe('openHomeWhenNoFolder', () => {
        it('opens the server home in this window when no folder is open', async () => {
            const fixture = createFixture();
            expect(await fixture.service.openHomeWhenNoFolder()).to.equal(true);
            expect(fixture.workspaceOpens).to.deep.equal([{ uri: home.toString(), preserveWindow: true }]);
        });

        it('leaves an open folder alone', async () => {
            const fixture = createFixture({ workspaceOpened: true });
            expect(await fixture.service.openHomeWhenNoFolder()).to.equal(false);
            expect(fixture.workspaceOpens).to.deep.equal([]);
        });

        it('does nothing when the home is not a folder the server can list', async () => {
            const fixture = createFixture({ homeIsFolder: false });
            expect(await fixture.service.openHomeWhenNoFolder()).to.equal(false);
            expect(fixture.workspaceOpens).to.deep.equal([]);
        });
    });
});
