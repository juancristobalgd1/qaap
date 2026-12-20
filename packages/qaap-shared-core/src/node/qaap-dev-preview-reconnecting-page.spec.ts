// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { handleIdentityProxyExtracted, handleReleaseExtracted } from './qaap-dev-preview-endpoint-streaming';
import { isQaapPreviewDocumentNavigation, renderQaapPreviewReconnectingHtml } from './qaap-dev-preview-reconnecting-page';

const PREVIEW_ID = 'u-dev-w-file-use-p-file-use-x-5919d906-0xut2gk18e7w31';

interface FakeResponse {
    statusCode?: number;
    headers: Record<string, string>;
    type?: string;
    body?: unknown;
}

function fakeResponse(): { res: Record<string, unknown>; sent: FakeResponse } {
    const sent: FakeResponse = { headers: {} };
    const res: Record<string, unknown> = {
        status(code: number) { sent.statusCode = code; return res; },
        set(headers: Record<string, string>) { Object.assign(sent.headers, headers); return res; },
        type(value: string) { sent.type = value; return res; },
        send(body: unknown) { sent.body = body; return res; },
        sendStatus(code: number) { sent.statusCode = code; return res; },
    };
    return { res, sent };
}

describe('qaap-dev-preview-reconnecting-page', () => {

    describe('isQaapPreviewDocumentNavigation', () => {
        it('is true for document and iframe navigations and html Accept GETs only', () => {
            expect(isQaapPreviewDocumentNavigation({ 'sec-fetch-dest': 'iframe' }, 'GET')).to.equal(true);
            expect(isQaapPreviewDocumentNavigation({ 'sec-fetch-dest': 'document' }, 'GET')).to.equal(true);
            expect(isQaapPreviewDocumentNavigation({ accept: 'text/html,application/xhtml+xml' }, 'GET')).to.equal(true);
            expect(isQaapPreviewDocumentNavigation({ accept: '*/*', 'sec-fetch-dest': 'script' }, 'GET')).to.equal(false);
            expect(isQaapPreviewDocumentNavigation({ 'sec-fetch-dest': 'document' }, 'POST')).to.equal(false);
        });
    });

    describe('renderQaapPreviewReconnectingHtml', () => {
        it('reloads itself, is bounded and carries only the generic message', () => {
            const html = renderQaapPreviewReconnectingHtml('final text');
            expect(html).to.contain('Reconnecting preview');
            expect(html).to.contain('location.reload()');
            expect(html).to.contain('"final text"');
            expect(html).to.not.contain(PREVIEW_ID);
        });

        it('escapes markup in the embedded final message so a translation cannot close the script tag', () => {
            const html = renderQaapPreviewReconnectingHtml('</script><b>x</b>');
            expect(html).to.not.contain('</script><b>');
            expect(html).to.contain('\\u003c/script>\\u003cb>x\\u003c/b>');
        });
    });

    describe('handleIdentityProxyExtracted without a live claim', () => {
        function ctxWithoutRecord(): { ctx: never; forwardHttp: sinon.SinonStub } {
            const forwardHttp = sinon.stub();
            const ctx = { previewForRequest: () => undefined, forwardHttp, isIdeListenPort: () => false };
            return { ctx: ctx as never, forwardHttp };
        }

        it('answers a page load with an auto-refreshing 503 page instead of the plain-text dead end', () => {
            const { ctx, forwardHttp } = ctxWithoutRecord();
            const { res, sent } = fakeResponse();
            handleIdentityProxyExtracted(ctx, { params: { previewId: PREVIEW_ID }, headers: { 'sec-fetch-dest': 'iframe' }, method: 'GET' } as never, res as never);
            expect(sent.statusCode).to.equal(503);
            expect(sent.type).to.equal('text/html');
            expect(sent.headers['Cache-Control']).to.equal('no-store');
            expect(String(sent.body)).to.contain('location.reload()');
            expect(forwardHttp.called).to.equal(false);
        });

        it('keeps the plain 403 for assets and fetches, and never forwards', () => {
            const { ctx, forwardHttp } = ctxWithoutRecord();
            const { res, sent } = fakeResponse();
            handleIdentityProxyExtracted(ctx, { params: { previewId: PREVIEW_ID }, headers: { accept: '*/*' }, method: 'GET' } as never, res as never);
            expect(sent.statusCode).to.equal(403);
            expect(sent.type).to.equal('text/plain');
            expect(forwardHttp.called).to.equal(false);
        });
    });

    describe('handleReleaseExtracted keepAccessToken', () => {
        function run(body: Record<string, unknown>): sinon.SinonStub {
            const record = { previewId: PREVIEW_ID, ownerLogin: 'dev', port: 5173 };
            const releasePreview = sinon.stub().returns(true);
            const ctx = {
                auth: { authenticate: () => ({ kind: 'skip' }), resolveUserLogin: () => 'dev' },
                portRegistry: { getForOwner: () => record, releasePreview },
                terminatePreviewProcess: () => undefined,
                previewPidLiveness: () => 'dead',
            };
            handleReleaseExtracted(ctx as never, { body } as never, fakeResponse().res as never);
            return releasePreview;
        }

        it('rotates the token on an explicit stop', () => {
            expect(run({ previewId: PREVIEW_ID }).firstCall.args[2]).to.equal(undefined);
        });

        it('retains the token only when the caller marks an internal re-claim', () => {
            expect(run({ previewId: PREVIEW_ID, keepAccessToken: true }).firstCall.args[2]).to.deep.equal({ keepAccessToken: true });
            expect(run({ previewId: PREVIEW_ID, keepAccessToken: 'yes' }).firstCall.args[2]).to.equal(undefined);
        });
    });
});
