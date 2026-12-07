// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    boundQaapBrowserSnapshotText,
    resolveQaapPreviewRouteUrl,
} from './qaap-browser-agent-scripts';

describe('qaap-browser-agent-scripts', () => {

    describe('resolveQaapPreviewRouteUrl', () => {
        it('preserves /qaap-preview/<id> prefix so app routes never escape to the Qaap shell', () => {
            expect(resolveQaapPreviewRouteUrl('http://127.0.0.1:41234/qaap-preview/abc123/', '/settings?tab=audio#top'))
                .to.equal('http://127.0.0.1:41234/qaap-preview/abc123/settings?tab=audio#top');
            expect(resolveQaapPreviewRouteUrl('http://127.0.0.1:41234/qaap-preview/abc123/nested/page', '/'))
                .to.equal('http://127.0.0.1:41234/qaap-preview/abc123/');
            expect(resolveQaapPreviewRouteUrl('https://app.qaap.dev/qaap-preview/abc123/old?x=1', '/play'))
                .to.equal('https://app.qaap.dev/qaap-preview/abc123/play');
        });

        it('preserves /qaap-dev/<port> prefix', () => {
            expect(resolveQaapPreviewRouteUrl('http://127.0.0.1:3000/qaap-dev/5173/home', '/about'))
                .to.equal('http://127.0.0.1:3000/qaap-dev/5173/about');
        });

        it('resolves root routes cleanly on isolated preview hosts', () => {
            expect(resolveQaapPreviewRouteUrl('https://xyz.preview.qaap.dev/old', '/dashboard?view=2'))
                .to.equal('https://xyz.preview.qaap.dev/dashboard?view=2');
            expect(resolveQaapPreviewRouteUrl('https://xyz.preview.qaap.dev/old', '/'))
                .to.equal('https://xyz.preview.qaap.dev/');
        });
    });

    describe('boundQaapBrowserSnapshotText', () => {
        it('collapses redundant whitespace and truncates over limit', () => {
            expect(boundQaapBrowserSnapshotText('  hello   world\n\n\nline 2  ')).to.equal('hello world\nline 2');
            expect(boundQaapBrowserSnapshotText('abcdefghij', 5)).to.equal('abcde…(truncated)');
        });
    });
});
