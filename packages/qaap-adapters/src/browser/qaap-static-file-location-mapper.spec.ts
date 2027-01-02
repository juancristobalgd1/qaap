// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Upstream FileLocationMapper's module graph touches `document` at import time.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { QaapStaticFileLocationMapper } from './qaap-static-file-location-mapper';
import { QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH } from '../common/qaap-static-file-preview';

disableImportJSDOM();

const UPSTREAM_URL = 'https://0a1b2c.mini-browser.qaaq.dev/mini-browser/workspace/repos/users/alice/o/r/index.html';
const ISOLATED_URL = `https://${'ab'.repeat(16)}.qaaq-preview.duckdns.org/docs/index.html`;

class TestMapper extends QaapStaticFileLocationMapper {
    hosted = true;
    responses: Array<{ status: number; body?: unknown }> = [];
    posted: string[] = [];

    constructor() {
        super();
        // Upstream's endpoint factory needs a browser; only its result matters here.
        (this as unknown as { miniBrowserEnvironment: unknown }).miniBrowserEnvironment = {
            getRandomEndpoint: () => ({ getRestUrl: () => ({ resolve: () => UPSTREAM_URL }) }),
        };
    }

    protected override isHostedRuntime(): boolean {
        return this.hosted;
    }

    protected override appOrigin(): string {
        return 'https://qaaq.dev';
    }

    protected override async postClaim(location: string): Promise<Response> {
        this.posted.push(location);
        const next = this.responses.shift() ?? { status: 500 };
        return {
            status: next.status,
            ok: next.status >= 200 && next.status < 300,
            json: async () => next.body,
        } as Response;
    }
}

describe('QaapStaticFileLocationMapper', () => {
    const file = 'file:///workspace/repos/users/alice/o/r/docs/index.html';

    it('takes file URIs over upstream FileLocationMapper and nothing else', () => {
        const mapper = new TestMapper();
        expect(mapper.canHandle(file)).to.equal(2);
        for (const location of ['https://a.com', 'http://localhost:3000', 'example.com', '/qaap-dev/3000/']) {
            expect(mapper.canHandle(location), location).to.equal(0);
        }
    });

    it('maps a workspace file to its isolated preview origin when hosted', async () => {
        const mapper = new TestMapper();
        mapper.responses.push({ status: 200, body: { previewId: 'ab'.repeat(16), previewUrl: ISOLATED_URL } });
        expect(await mapper.map(file)).to.equal(ISOLATED_URL);
        expect(mapper.posted).to.deep.equal([file]);
        expect(QAAP_STATIC_FILE_PREVIEW_CLAIM_PATH).to.equal('/qaap/api/static-preview/claim');
    });

    it('keeps the upstream mini-browser mapping locally and on the desktop, without asking the backend', async () => {
        const mapper = new TestMapper();
        mapper.hosted = false;
        expect(await mapper.map(file)).to.equal(UPSTREAM_URL);
        expect(mapper.posted).to.deep.equal([]);
    });

    it('keeps the upstream mapping when the backend has no isolated origin configured', async () => {
        const mapper = new TestMapper();
        mapper.responses.push({ status: 501, body: { error: 'Isolated previews are not configured.' } });
        expect(await mapper.map(file)).to.equal(UPSTREAM_URL);
    });

    it('awaits MiniBrowserEnvironment.hostPatternPromise before delegating to super.map', async () => {
        const mapper = new TestMapper();
        mapper.hosted = false;
        let ready = false;
        let resolvePattern: ((v: string) => void) | undefined;
        (mapper as unknown as { miniBrowserEnvironment: unknown }).miniBrowserEnvironment = {
            hostPatternPromise: new Promise<string>(resolve => {
                resolvePattern = value => {
                    ready = true;
                    resolve(value);
                };
            }),
            getRandomEndpoint: () => {
                if (!ready) {
                    throw new Error('MiniBrowserEnvironment is not finished initializing');
                }
                return { getRestUrl: () => ({ resolve: () => UPSTREAM_URL }) };
            },
        };
        const mapped = mapper.map(file);
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(ready).to.equal(false);
        resolvePattern?.('{{hostname}}');
        expect(await mapped).to.equal(UPSTREAM_URL);
    });

    it('fails instead of framing anything when the claim is refused', async () => {
        const mapper = new TestMapper();
        mapper.responses.push({ status: 403, body: { error: 'Forbidden' } });
        let error: unknown;
        try {
            await mapper.map(file);
        } catch (caught) {
            error = caught;
        }
        expect(String(error)).to.contain('HTTP 403');
    });

    it('never frames a returned URL on the Qaap origin or with a non-capability host', async () => {
        for (const previewUrl of ['https://qaaq.dev/docs/index.html', 'https://evil.qaaq-preview.duckdns.org/', 'javascript:alert(1)']) {
            const mapper = new TestMapper();
            mapper.responses.push({ status: 200, body: { previewId: 'x', previewUrl } });
            let error: unknown;
            try {
                await mapper.map(file);
            } catch (caught) {
                error = caught;
            }
            expect(error, previewUrl).to.be.instanceOf(Error);
        }
    });
});
