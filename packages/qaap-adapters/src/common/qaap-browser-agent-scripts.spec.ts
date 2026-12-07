// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { JSDOM } from 'jsdom';
import {
    QAAP_AGENT_LIVE_STAGE_ID,
    boundQaapBrowserSnapshotText,
    buildQaapBrowserAgentAuraScript,
    buildQaapBrowserInteractScript,
    resolveQaapPreviewRouteUrl,
    type QaapBrowserPreparedTarget,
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

    describe('live cursor + Apple Intelligence border stage', () => {
        function createMockPage(): JSDOM {
            const dom = new JSDOM(
                `<!doctype html><html><body>
                    <h1>Demo</h1>
                    <button id="go">Submit</button>
                    <input id="name" type="text" value="" />
                </body></html>`,
                { url: 'http://127.0.0.1:41234/qaap-preview/demo/', runScripts: 'outside-only' },
            );
            // Force reduced motion in unit tests so animation timers complete immediately.
            Object.defineProperty(dom.window, 'matchMedia', {
                value: () => ({ matches: true }),
                configurable: true,
            });
            for (const el of Array.from(dom.window.document.querySelectorAll('button, input'))) {
                el.getBoundingClientRect = () => ({
                    left: 120,
                    top: 180,
                    right: 260,
                    bottom: 220,
                    width: 140,
                    height: 40,
                    x: 120,
                    y: 180,
                    toJSON: () => ({}),
                });
            }
            return dom;
        }

        it('mounts Shadow DOM stage with Apple Intelligence border and glides cursor to click without polluting body text', async () => {
            const dom = createMockPage();
            try {
                let clicks = 0;
                dom.window.document.getElementById('go')!.addEventListener('click', () => { clicks++; });

                const script = buildQaapBrowserInteractScript({
                    action: 'click',
                    selector: '#go',
                    performClickInDom: true,
                });
                const result = await Promise.resolve(dom.window.eval(script)) as QaapBrowserPreparedTarget;
                expect(result.ok).to.equal(true);
                expect(result.performedInDom).to.equal(true);
                expect(clicks).to.equal(1);

                const stageHost = dom.window.document.getElementById(QAAP_AGENT_LIVE_STAGE_ID);
                expect(stageHost).to.not.equal(null);
                expect(stageHost!.getAttribute('aria-hidden')).to.equal('true');
                const shadow = stageHost!.shadowRoot!;
                expect(shadow).to.not.equal(null);
                expect(shadow.querySelector('.ai-border.is-active')).to.not.equal(null);
                expect(shadow.querySelector('.cursor-wrap.is-visible')).to.not.equal(null);
                expect(shadow.querySelector('.cursor-tag')?.textContent).to.equal('Click');
                // App body text must stay completely untouched by the Shadow DOM stage.
                expect(dom.window.document.body.textContent).to.not.include('Click');

                // Clearing aura removes active border state cleanly.
                dom.window.eval(buildQaapBrowserAgentAuraScript(false));
                expect(shadow.querySelector('.ai-border.is-active')).to.equal(null);
            } finally {
                dom.window.close();
            }
        });

        it('preserves text as input content for type and fill commands', async () => {
            const dom = createMockPage();
            try {
                const fillScript = buildQaapBrowserInteractScript({
                    action: 'fill',
                    selector: '#name',
                    text: 'Alice',
                    performClickInDom: true,
                });
                const fillRes = await Promise.resolve(dom.window.eval(fillScript)) as QaapBrowserPreparedTarget;
                expect(fillRes.ok).to.equal(true);
                expect((dom.window.document.getElementById('name') as HTMLInputElement).value).to.equal('Alice');

                const typeScript = buildQaapBrowserInteractScript({
                    action: 'type',
                    selector: '#name',
                    text: ' Smith',
                    performClickInDom: true,
                });
                const typeRes = await Promise.resolve(dom.window.eval(typeScript)) as QaapBrowserPreparedTarget;
                expect(typeRes.ok).to.equal(true);
                expect((dom.window.document.getElementById('name') as HTMLInputElement).value).to.equal('Alice Smith');
            } finally {
                dom.window.close();
            }
        });
    });
});
