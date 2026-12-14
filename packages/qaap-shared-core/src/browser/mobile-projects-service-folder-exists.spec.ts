// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import URI from '@theia/core/lib/common/uri';
import { FileOperationError, FileOperationResult } from '@theia/filesystem/lib/common/files';
import type { MobileProjectsService } from './mobile-projects-service';
import type { MobileProjectEntry } from './mobile-projects-types';

describe('MobileProjectsService.projectFolderExists', () => {

    let disableJSDOM: (() => void) | undefined;
    let serviceCtor: typeof MobileProjectsService;

    before(() => {
        disableJSDOM = enableJSDOM();
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        serviceCtor = require('./mobile-projects-service').MobileProjectsService;
    });

    after(() => disableJSDOM?.());

    const project = { id: 'p1', name: 'demo', uri: new URI('file:///workspace/repos/users/alice/acme/demo') } as unknown as MobileProjectEntry;

    function serviceResolving(resolve: () => Promise<unknown>): MobileProjectsService {
        const service = Object.create(serviceCtor.prototype) as MobileProjectsService;
        Object.assign(service, { fileService: { resolve }, projectIdsWithMissingFolder: new Set<string>() });
        return service;
    }

    it('answers true and keeps the project usable when the folder resolves', async () => {
        const service = serviceResolving(async () => ({}));
        expect(await service.projectFolderExists(project)).to.equal(true);
        expect(service.isProjectFolderKnownMissing(project)).to.equal(false);
    });

    it('marks the folder missing only on a real "not found"', async () => {
        const service = serviceResolving(async () => {
            throw new FileOperationError('gone', FileOperationResult.FILE_NOT_FOUND);
        });
        expect(await service.projectFolderExists(project)).to.equal(false);
        expect(service.isProjectFolderKnownMissing(project)).to.equal(true);
    });

    it('does not mark the folder missing when the check itself fails (connection, permissions)', async () => {
        for (const error of [new Error('connection closed'), new FileOperationError('denied', FileOperationResult.FILE_PERMISSION_DENIED)]) {
            const service = serviceResolving(async () => { throw error; });
            expect(await service.projectFolderExists(project)).to.equal(undefined);
            expect(service.isProjectFolderKnownMissing(project)).to.equal(false);
        }
    });

    it('forgets a missing mark once the folder resolves again', async () => {
        let missing = true;
        const service = serviceResolving(async () => {
            if (missing) {
                throw new FileOperationError('gone', FileOperationResult.FILE_NOT_FOUND);
            }
            return {};
        });
        await service.projectFolderExists(project);
        missing = false;
        await service.projectFolderExists(project);
        expect(service.isProjectFolderKnownMissing(project)).to.equal(false);
    });
});
