// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { rememberQaapPreviewDisplayPort } from './qaap-preview-display-port-registry';
import {
    resolveRememberedPreviewIdentityUrl,
    toPreviewHistoryDisplayUrl,
    toPreviewUrlBarDisplayUrl,
} from './qaap-preview-url-utils';

describe('qaap-preview-url-utils display port mapping', () => {
    const ide = 'http://localhost:3000';
    const identity = 'http://1a2b3c4d5e6f70818293a4b5c6d7e8f9.localhost:53784';

    before(() => {
        rememberQaapPreviewDisplayPort(`${identity}/`, 5199);
    });

    it('shows an isolated identity URL as localhost:<port> and strips the preview token', () => {
        expect(toPreviewHistoryDisplayUrl(`${identity}/`, ide)).to.equal('http://localhost:5199/');
        expect(toPreviewHistoryDisplayUrl(`${identity}/dashboard?qaap_preview_token=abc&tab=1#top`, ide))
            .to.equal('http://localhost:5199/dashboard?tab=1#top');
        expect(toPreviewUrlBarDisplayUrl(`${identity}/dashboard?qaap_preview_token=abc`, ide))
            .to.equal('http://localhost:5199/dashboard');
    });

    it('leaves identity URLs without a remembered port unchanged', () => {
        const unknown = 'http://ffffeeee00001111222233334444aaaa.localhost:53784/app/';
        expect(toPreviewUrlBarDisplayUrl(unknown, ide)).to.equal(unknown);
        expect(toPreviewHistoryDisplayUrl(unknown, ide)).to.equal(unknown);
    });

    it('leaves same-origin and external URLs unchanged in the URL bar', () => {
        expect(toPreviewUrlBarDisplayUrl('https://example.com/docs', ide)).to.equal('https://example.com/docs');
        expect(toPreviewUrlBarDisplayUrl(`${ide}/qaap-preview/p1/`, ide)).to.equal(`${ide}/qaap-preview/p1/`);
    });

    it('maps a typed localhost:<port> address back to the remembered identity origin', () => {
        expect(resolveRememberedPreviewIdentityUrl('http://localhost:5199/dashboard?tab=1'))
            .to.equal(`${identity}/dashboard?tab=1`);
        expect(resolveRememberedPreviewIdentityUrl('localhost:5199/'))
            .to.equal(`${identity}/`);
        expect(resolveRememberedPreviewIdentityUrl('http://127.0.0.1:5199/x#frag'))
            .to.equal(`${identity}/x#frag`);
    });

    it('does not touch typed external URLs or ports with no remembered origin', () => {
        expect(resolveRememberedPreviewIdentityUrl('https://example.com:5199/'))
            .to.equal('https://example.com:5199/');
        expect(resolveRememberedPreviewIdentityUrl('http://localhost:5298/'))
            .to.equal('http://localhost:5298/');
        expect(resolveRememberedPreviewIdentityUrl('http://localhost/'))
            .to.equal('http://localhost/');
        expect(resolveRememberedPreviewIdentityUrl('not a url'))
            .to.equal('not a url');
    });
});
