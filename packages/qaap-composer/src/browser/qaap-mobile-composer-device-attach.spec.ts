// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
import URI from '@theia/core/lib/common/uri';
import type { AIVariableResolutionRequest } from '@theia/ai-core';
import type { StickyComposerContextEntry } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import type { QaapAgentAttachmentRef } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import type { MobileComposerAttachHandlers } from './qaap-mobile-composer-device-attach';

const ID_TEXT = '0123456789abcdef0123456789abcdef';
const ID_PNG = 'fedcba9876543210fedcba9876543210';

interface UploadCall {
    readonly body: unknown;
    readonly name: string | undefined;
    readonly type: string | undefined;
}

/**
 * A `FileService` that must never be touched: the attach path uploads instead of writing into the project. Every
 * method records a call so a test can assert the project stayed untouched.
 */
function recordingFileService(): { readonly calls: string[]; readonly fileService: never } {
    const calls: string[] = [];
    const record = (name: string) => async (): Promise<void> => { calls.push(name); };
    const fileService = {
        write: record('write'),
        writeFile: record('writeFile'),
        delete: record('delete'),
        createFolder: record('createFolder'),
        exists: async (): Promise<boolean> => { calls.push('exists'); return false; },
    };
    return { calls, fileService: fileService as never };
}

function deferredHandlers(uploadTargetDir?: URI): {
    handlers: MobileComposerAttachHandlers;
    settled: Promise<
        { readonly kind: 'finalize'; readonly request: AIVariableResolutionRequest; readonly attachment?: QaapAgentAttachmentRef }
        | { readonly kind: 'remove'; readonly error?: unknown }
    >;
    appended: StickyComposerContextEntry[];
} {
    type Settled = Awaited<ReturnType<typeof deferredHandlers>['settled']>;
    let resolveSettled: (value: Settled) => void = () => undefined;
    const settled = new Promise<Settled>(resolve => { resolveSettled = resolve; });
    const appended: StickyComposerContextEntry[] = [];
    return {
        settled,
        appended,
        handlers: {
            uploadTargetDir,
            appendOptimistic: entry => appended.push(entry),
            finalizeOptimistic: (_id, request, attachment) => resolveSettled({ kind: 'finalize', request, attachment }),
            removeOptimistic: (_id, error) => resolveSettled({ kind: 'remove', error }),
        },
    };
}

// `qaap-mobile-composer-device-attach` transitively imports browser services (@theia/workspace,
// @theia/filesystem) that touch `document` at module-load time, so require it lazily after JSDOM.
function loadAttach(): typeof import('./qaap-mobile-composer-device-attach') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('./qaap-mobile-composer-device-attach');
}

const UNUSED_SERVICES = { fileUploadService: {}, fileService: {}, workspaceService: { tryGetRoots: () => [] } } as never;

describe('qaap-mobile-composer-device-attach', () => {
    let disableJSDOM: (() => void) | undefined;
    const originalFetch = globalThis.fetch;
    let uploads: UploadCall[];
    let respond: (call: UploadCall) => Response;

    before(() => {
        disableJSDOM = enableJSDOM();
        // @lumino/dragdrop (pulled transitively via FILE_VARIABLE) references DragEvent at load time,
        // which jsdom does not provide. A stub is enough — these tests never dispatch drag events.
        const globals = globalThis as unknown as { DragEvent?: unknown };
        if (!globals.DragEvent) {
            globals.DragEvent = class DragEvent {};
        }
    });

    after(() => {
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    beforeEach(() => {
        uploads = [];
        respond = call => Response.json({
            id: ID_TEXT,
            name: call.name ?? 'upload',
            mimeType: call.type ?? 'application/octet-stream',
            size: 4,
        }, { status: 201 });
        globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
            const headers = init?.headers as Record<string, string>;
            const call: UploadCall = {
                body: init?.body,
                name: headers['x-qaap-attachment-name'] ?? undefined,
                type: headers['x-qaap-attachment-type'] ?? undefined,
            };
            uploads.push(call);
            return respond(call);
        }) as typeof fetch;
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('shows a pending chip at once, uploads the file and finalizes it with the attachment ref', async () => {
        const { attachDeviceFilesOptimistic } = loadAttach();
        const { handlers, settled, appended } = deferredHandlers(new URI('file:///proj'));
        const file = new File(['hola'], 'notes.txt', { type: 'text/plain' });

        attachDeviceFilesOptimistic([file], UNUSED_SERVICES, handlers);
        expect(appended.length).to.equal(1);
        expect(appended[0]!.pending).to.equal(true);
        expect(appended[0]!.displayName).to.equal('notes.txt');

        const result = await settled;
        expect(result.kind).to.equal('finalize');
        if (result.kind === 'finalize') {
            expect(result.attachment).to.deep.equal({ id: ID_TEXT, name: 'notes.txt', mimeType: 'text/plain', size: 4 });
            expect(result.request.arg).to.equal(`__qaap_attachment__:${ID_TEXT}`);
        }
        expect(uploads).to.have.length(1);
        expect(uploads[0]!.body).to.equal(file);
        expect(uploads[0]!.name).to.equal('notes.txt');
    });

    it('never writes into the project: no FileService call and no .qaap-attachments path', async () => {
        const { attachDeviceFilesOptimistic } = loadAttach();
        const { calls, fileService } = recordingFileService();
        const { handlers, settled } = deferredHandlers(new URI('file:///proj'));

        attachDeviceFilesOptimistic([new File(['dropped'], 'README.md', { type: 'text/markdown' })],
            { fileUploadService: {}, fileService, workspaceService: { tryGetRoots: () => [{ resource: new URI('file:///proj') }] } } as never,
            handlers);
        await settled;

        expect(calls).to.deep.equal([]);
        expect(uploads).to.have.length(1);
    });

    it('uploads even when no workspace root or upload directory is open (attachments do not live in the project)', async () => {
        const { attachDeviceFilesOptimistic } = loadAttach();
        const { handlers, settled } = deferredHandlers(undefined);

        attachDeviceFilesOptimistic([new File(['hola'], 'notes.txt', { type: 'text/plain' })], UNUSED_SERVICES, handlers);
        const result = await settled;

        expect(result.kind).to.equal('finalize');
        expect(uploads).to.have.length(1);
    });

    it('sends an image within the cap as the original bytes, and finalizes it as an image attachment', async () => {
        const { attachDeviceFilesOptimistic } = loadAttach();
        const { handlers, settled } = deferredHandlers(new URI('file:///proj'));
        const file = new File(['fake-png'], 'screen.png', { type: 'image/png' });
        respond = () => Response.json({ id: ID_PNG, name: 'screen.png', mimeType: 'image/png', size: 8 }, { status: 201 });

        attachDeviceFilesOptimistic([file], UNUSED_SERVICES, handlers);
        const result = await settled;

        expect(uploads[0]!.body).to.equal(file);
        expect(result.kind).to.equal('finalize');
        if (result.kind === 'finalize') {
            expect(result.request.variable.name).to.equal('imageContext');
            expect(result.request.arg).to.equal(`__qaap_attachment__:${ID_PNG}`);
            expect(result.attachment?.mimeType).to.equal('image/png');
        }
    });

    it('removes the chip and carries the server error when the upload is rejected', async () => {
        const { attachDeviceFilesOptimistic } = loadAttach();
        const { handlers, settled, appended } = deferredHandlers(new URI('file:///proj'));
        respond = () => Response.json({ error: 'The attachment is larger than 10 MB.' }, { status: 413 });

        attachDeviceFilesOptimistic([new File(['x'], 'big.bin')], UNUSED_SERVICES, handlers);
        const result = await settled;

        expect(result.kind).to.equal('remove');
        if (result.kind === 'remove') {
            expect(result.error).to.be.instanceOf(Error);
            expect((result.error as Error).message).to.equal('The attachment is larger than 10 MB.');
        }
        expect(appended).to.have.length(1);
    });

    it('createFileContextFromDeviceFiles uploads every picked file and returns one attachment request each', async () => {
        const { createFileContextFromDeviceFiles } = loadAttach();
        respond = call => Response.json({ id: call.name === 'a.txt' ? ID_TEXT : ID_PNG, name: call.name, mimeType: 'text/plain', size: 1 }, { status: 201 });

        const requests = await createFileContextFromDeviceFiles([new File(['a'], 'a.txt'), new File(['b'], 'b.txt')]);

        expect(uploads.map(call => call.name)).to.deep.equal(['a.txt', 'b.txt']);
        expect(requests.map(request => request.arg)).to.deep.equal([
            `__qaap_attachment__:${ID_TEXT}`,
            `__qaap_attachment__:${ID_PNG}`,
        ]);
    });

    it('uploadInlineComposerImages uploads each base64 screenshot and returns attachment requests', async () => {
        const { uploadInlineComposerImages } = loadAttach();
        respond = () => Response.json({ id: ID_PNG, name: 'shot.png', mimeType: 'image/png', size: 3 }, { status: 201 });

        const requests = await uploadInlineComposerImages([{ name: 'shot.png', mimeType: 'image/png', data: btoa('png') }] as never);

        expect(uploads).to.have.length(1);
        expect(uploads[0]!.type).to.equal('image/png');
        expect(requests).to.have.length(1);
        expect(requests[0]!.arg).to.equal(`__qaap_attachment__:${ID_PNG}`);
        expect(requests[0]!.variable.name).to.equal('imageContext');
    });

    it('the attachment request of a text file is a file variable that names only the id', () => {
        const { composerAttachmentRequest } = loadAttach();
        const request = composerAttachmentRequest({ id: ID_TEXT, name: 'notes.txt', mimeType: 'text/plain', size: 4 });

        expect(request.variable.name).to.equal('file');
        expect(request.arg).to.equal(`__qaap_attachment__:${ID_TEXT}`);
    });

    it('the chip of a finished attachment shows its name, and an image keeps its blob thumbnail', () => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { resolveStickyComposerContextEntry } = require('./qaap-sticky-composer-context-ui');
        const { composerAttachmentRequest } = loadAttach();
        const textRef: QaapAgentAttachmentRef = { id: ID_TEXT, name: 'notes.txt', mimeType: 'text/plain', size: 4 };
        const imageRef: QaapAgentAttachmentRef = { id: ID_PNG, name: 'screen.png', mimeType: 'image/png', size: 8 };

        const fileView = resolveStickyComposerContextEntry({
            id: 'f', request: composerAttachmentRequest(textRef), attachment: textRef,
        });
        const imageView = resolveStickyComposerContextEntry({
            id: 'i', request: composerAttachmentRequest(imageRef), attachment: imageRef, localPreviewSrc: 'blob:screen',
        });

        expect(fileView.title).to.equal('notes.txt');
        expect(fileView.attachmentKind).to.equal('file');
        expect(imageView.title).to.equal('screen.png');
        expect(imageView.attachmentKind).to.equal('image');
        expect(imageView.previewSrc).to.equal('blob:screen');
        expect(imageView.pending).to.not.equal(true);
    });

    it('prunes attachment folders older than 30 days once per project per session, keeping recent ones and the .gitignore', async () => {
        const { pruneOldComposerAttachments, resetComposerAttachmentPruneStateForTests, QAAP_COMPOSER_ATTACHMENT_MAX_AGE_MS } = loadAttach();
        resetComposerAttachmentPruneStateForTests();
        const now = 1_800_000_000_000;
        const dir = new URI('file:///proj/.qaap-attachments');
        const deleted: string[] = [];
        const fileService = {
            resolve: async () => ({
                children: [
                    { resource: dir.resolve('old11111'), isDirectory: true, mtime: now - QAAP_COMPOSER_ATTACHMENT_MAX_AGE_MS - 1 },
                    { resource: dir.resolve('new22222'), isDirectory: true, mtime: now - 1000 },
                    { resource: dir.resolve('.gitignore'), isDirectory: false, mtime: 0 },
                ],
            }),
            delete: async (uri: URI) => { deleted.push(uri.path.base); },
        };
        expect(await pruneOldComposerAttachments(dir, fileService as never, now)).to.equal(1);
        expect(deleted).to.deep.equal(['old11111']);
        // Second call in the same session: no second sweep.
        expect(await pruneOldComposerAttachments(dir, fileService as never, now)).to.equal(0);
        expect(deleted).to.deep.equal(['old11111']);
    });
});
