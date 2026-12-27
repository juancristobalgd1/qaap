// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Emitter } from '@theia/core/lib/common/event';
import URI from '@theia/core/lib/common/uri';
import type { FileService } from '@theia/filesystem/lib/browser/file-service';
import { FileChangesEvent, FileChangeType } from '@theia/filesystem/lib/common/files';
import { createTranscriptFilesViewServices } from './qaap-transcript-file-open';
import type { TranscriptFileChange } from './qaap-transcript-files-view';

disableImportJSDOM();

describe('createTranscriptFilesViewServices file watch', () => {

    it('reports the changed resources, and no detail after any kind of reconnection', () => {
        const files = new Emitter<FileChangesEvent>();
        const socketReopened = new Emitter<void>();
        const channelReopened = new Emitter<void>();
        const disableJSDOM = enableJSDOM();
        try {
            const unused = undefined as never;
            const services = createTranscriptFilesViewServices(unused, { onDidFilesChange: files.event } as unknown as FileService, unused, unused,
                undefined, undefined, undefined, undefined, undefined, [socketReopened.event, channelReopened.event]);
            const seen: Array<readonly TranscriptFileChange[] | undefined> = [];
            const watch = services.watchFileTreeChanges!(changes => seen.push(changes));
            files.fire(new FileChangesEvent([{ resource: new URI('file:///repo/a'), type: FileChangeType.DELETED }]));
            socketReopened.fire();
            channelReopened.fire();
            watch.dispose();
            socketReopened.fire();
            expect(seen).to.deep.equal([[{ resourcePath: 'file:///repo/a', type: 'deleted' }], undefined, undefined]);
        } finally {
            disableJSDOM();
        }
    });
});
