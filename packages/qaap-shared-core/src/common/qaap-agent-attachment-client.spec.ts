// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_AGENT_ATTACHMENT_API_PATH } from './qaap-agent-attachment-contract';
import { QaapAgentAttachmentUploadError, uploadQaapAgentAttachment } from './qaap-agent-attachment-client';

const ID = '0123456789abcdef0123456789abcdef';

describe('uploadQaapAgentAttachment', () => {
    const originalFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it('POSTs the raw bytes with the name and declared type in headers and returns the ref', async () => {
        let url = '';
        let init: RequestInit | undefined;
        globalThis.fetch = (async (input: RequestInfo | URL, requestInit?: RequestInit) => {
            url = String(input);
            init = requestInit;
            return Response.json({ id: ID, name: 'report final.pdf', mimeType: 'application/pdf', size: 4 }, { status: 201 });
        }) as typeof fetch;
        const file = new File(['%PDF'], 'report final.pdf', { type: 'application/pdf' });

        const ref = await uploadQaapAgentAttachment(file, 'report final.pdf');

        expect(url).to.equal(QAAP_AGENT_ATTACHMENT_API_PATH);
        expect(init?.method).to.equal('POST');
        expect(init?.credentials).to.equal('include');
        expect(init?.body).to.equal(file);
        const headers = init?.headers as Record<string, string>;
        expect(headers['Content-Type']).to.equal('application/octet-stream');
        expect(headers['x-qaap-attachment-name']).to.equal(encodeURIComponent('report final.pdf'));
        expect(headers['x-qaap-attachment-type']).to.equal('application/pdf');
        expect(ref).to.deep.equal({ id: ID, name: 'report final.pdf', mimeType: 'application/pdf', size: 4 });
    });

    it('uses the explicit declared type over the blob type and passes the abort signal', async () => {
        let init: RequestInit | undefined;
        globalThis.fetch = (async (_input: RequestInfo | URL, requestInit?: RequestInit) => {
            init = requestInit;
            return Response.json({ id: ID, name: 'a.jpg', mimeType: 'image/jpeg', size: 1 });
        }) as typeof fetch;
        const controller = new AbortController();

        await uploadQaapAgentAttachment(new Blob(['x'], { type: 'image/png' }), 'a.jpg', {
            declaredType: 'image/jpeg',
            signal: controller.signal,
        });

        const headers = init?.headers as Record<string, string>;
        expect(headers['x-qaap-attachment-type']).to.equal('image/jpeg');
        expect(init?.signal).to.equal(controller.signal);
    });

    it('throws an error carrying the server {error} text and the status', async () => {
        globalThis.fetch = (async () => Response.json({ error: 'The attachment is larger than 10 MB.' }, { status: 413 })) as typeof fetch;

        const error = await uploadQaapAgentAttachment(new Blob(['x']), 'big.bin').catch((e: unknown) => e);

        expect(error).to.be.instanceOf(QaapAgentAttachmentUploadError);
        expect((error as QaapAgentAttachmentUploadError).status).to.equal(413);
        expect((error as Error).message).to.equal('The attachment is larger than 10 MB.');
    });

    it('falls back to a status message when the error body is not JSON', async () => {
        globalThis.fetch = (async () => new Response('Bad Gateway', { status: 502 })) as typeof fetch;

        const error = await uploadQaapAgentAttachment(new Blob(['x']), 'a.txt').catch((e: unknown) => e);

        expect((error as QaapAgentAttachmentUploadError).status).to.equal(502);
        expect((error as Error).message).to.contain('502');
    });

    it('rejects a success response whose id does not match the attachment id pattern', async () => {
        globalThis.fetch = (async () => Response.json({ id: '../../etc/passwd', name: 'a', mimeType: 'text/plain', size: 1 })) as typeof fetch;

        const error = await uploadQaapAgentAttachment(new Blob(['x']), 'a.txt').catch((e: unknown) => e);

        expect(error).to.be.instanceOf(Error);
        expect(error).to.not.be.instanceOf(QaapAgentAttachmentUploadError);
    });

    it('rejects a success response missing the size', async () => {
        globalThis.fetch = (async () => Response.json({ id: ID, name: 'a', mimeType: 'text/plain' })) as typeof fetch;

        const error = await uploadQaapAgentAttachment(new Blob(['x']), 'a.txt').catch((e: unknown) => e);

        expect(error).to.be.instanceOf(Error);
    });
});
