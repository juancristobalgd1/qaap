// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    buildQaapVisualFlowMarkdown,
    buildQaapVisualVerificationFailureMarkdown,
    buildQaapVisualVerificationMarkdown,
    buildQaapVisualVideoMarkdown,
    findQaapVisualVerificationPreviewUrl,
    normalizeQaapVisualPreviewUrl,
    conversationLikelyNeedsVisualVerification,
    findQaapCaptureDirectivesInText,
    parseQaapCaptureDirective,
    QAAP_VISUAL_VERIFICATION_MARKER,
    QAAP_VISUAL_REPAIR_REQUIRED_MARKER,
    textContainsQaapCaptureDirective,
} from './qaap-visual-verification';

describe('qaap-visual-verification', () => {
    it('builds persistent screenshot evidence with warnings', () => {
        const markdown = buildQaapVisualVerificationMarkdown('/evidence/1', {
            status: 'warning',
            summary: 'Preview loaded with 2 findings.',
            issues: ['Missing page heading', 'One broken image'],
        });
        expect(markdown).to.contain(QAAP_VISUAL_VERIFICATION_MARKER);
        expect(markdown).to.contain('Needs fixes');
        expect(markdown).to.contain('Missing page heading');
        expect(markdown).to.contain('![QAAP preview evidence](/evidence/1)');
    });

    it('does not start a code repair loop for preview infrastructure failures', () => {
        const markdown = buildQaapVisualVerificationFailureMarkdown('spawn error: spawn pnpm ENOENT', false);
        expect(markdown).to.contain('Screenshot unavailable');
        expect(markdown).to.contain('spawn pnpm ENOENT');
        expect(markdown).to.contain('a problem on Qaap\'s side, not in the project: it has been reported as a Qaap repair');
        expect(markdown).to.not.contain(QAAP_VISUAL_REPAIR_REQUIRED_MARKER);
    });

    it('keeps the bounded repair loop for failures that need a project fix', () => {
        const markdown = buildQaapVisualVerificationFailureMarkdown('The app could not be captured.');
        expect(markdown).to.contain(QAAP_VISUAL_REPAIR_REQUIRED_MARKER);
    });

    it('adds an integrated-browser link for a live preview', () => {
        const markdown = buildQaapVisualVerificationMarkdown('/evidence/1', {
            status: 'passed',
            readiness: 'render_ready',
            summary: 'The page rendered cleanly.',
            issues: [],
        }, '/qaap-preview/u-dev-w-app-p-app-x-visual-abc123/');

        expect(markdown).to.contain('[Open preview in the integrated browser](/qaap-preview/');
    });

    it('normalizes only Qaap preview paths for evidence links', () => {
        expect(normalizeQaapVisualPreviewUrl('https://qaap.example/qaap-preview/demo/checkout'))
            .to.equal('/qaap-preview/demo/checkout');
        expect(normalizeQaapVisualPreviewUrl('https://qaap.example/untrusted/path')).to.equal(undefined);
    });

    it('keeps isolated-origin preview links absolute instead of dropping them', () => {
        const isolated = 'https://0123456789abcdef0123456789abcdef.previews.qaap.example/checkout?step=2#pay';
        expect(normalizeQaapVisualPreviewUrl(isolated)).to.equal(isolated);
        expect(normalizeQaapVisualPreviewUrl('https://0123456789abcdef0123456789abcdef.example/checkout')).to.equal(undefined);
        expect(normalizeQaapVisualPreviewUrl('https://not-a-label.previews.qaap.example/')).to.equal(undefined);
    });

    it('builds one evidence block per walked route, marked once', () => {
        const markdown = buildQaapVisualFlowMarkdown([
            { label: '/', imageUrl: '/evidence/1', result: { status: 'passed', summary: 'Home ok.', issues: [] } },
            { label: '/checkout', imageUrl: '/evidence/2', result: { status: 'warning', summary: '1 finding.', issues: ['overflow'] } },
        ]);
        expect(markdown.match(/\[QAAP visual verification\]/g)).to.have.length(1);
        expect(markdown).to.contain('Needs fixes');
        expect(markdown).to.contain('Walked 2 pages of the app flow.');
        expect(markdown).to.contain('![QAAP preview evidence /](/evidence/1)');
        expect(markdown).to.contain('![QAAP preview evidence /checkout](/evidence/2)');
        expect(markdown).to.contain('- overflow');
    });

    it('captures when the agent invokes the [QAAP capture] directive', () => {
        expect(conversationLikelyNeedsVisualVerification({
            messages: [
                { role: 'user', content: 'levanta la app y muestra una captura de la primera pantalla' },
                { role: 'agent', content: 'La app está lista en el 8080.\n\n[QAAP capture]' },
            ],
        })).to.equal(true);
        // Directive inside a text segment counts too.
        expect(conversationLikelyNeedsVisualVerification({
            messages: [{
                role: 'agent',
                content: 'done',
                segments: [{ type: 'text', content: 'Listo.\n[QAAP capture: / /pricing]' }],
            }],
        })).to.equal(true);
    });

    it('captures mechanically when the turn edited a renderable file', () => {
        expect(conversationLikelyNeedsVisualVerification({
            messages: [{
                role: 'agent',
                content: 'done',
                segments: [{ type: 'tool', name: 'Edit', args: '{"file_path":"src/App.tsx"}' }],
            }],
        })).to.equal(true);
    });

    it('stays quiet without a directive or renderable edits — no natural-language guessing', () => {
        // Ask-only reply, nothing edited.
        expect(conversationLikelyNeedsVisualVerification({
            messages: [
                { role: 'user', content: 'creme un cambio en la ui' },
                { role: 'agent', content: '¿Dónde está el proyecto? ¿Qué debe mostrar?' },
            ],
        })).to.equal(false);
        // Non-visual edit and no directive: the agent decides, not a keyword list.
        expect(conversationLikelyNeedsVisualVerification({
            messages: [
                { role: 'user', content: 'dame una evidencia visual de esta aplicacion' },
                {
                    role: 'agent',
                    content: 'Aquí tienes una descripción de la app…',
                    segments: [{ type: 'tool', name: 'Write', args: '{"file_path":"notes.md"}' }],
                },
            ],
        })).to.equal(false);
    });

    it('parses directive routes with validation and cap', () => {
        expect(parseQaapCaptureDirective({ content: 'Listo.\n[QAAP capture]' }))
            .to.deep.equal({ requested: true, mode: 'image', routes: [] });
        expect(parseQaapCaptureDirective({ content: '[qaap capture: / /Pricing /a/b bad-route /c /d]' }))
            .to.deep.equal({ requested: true, mode: 'image', routes: ['/', '/pricing', '/a/b'] });
        expect(parseQaapCaptureDirective({ content: 'sin directiva' }))
            .to.deep.equal({ requested: false, mode: 'image', routes: [] });
    });

    it('parses the video-record directive', () => {
        expect(parseQaapCaptureDirective({ content: 'Grabado.\n[QAAP record]' }))
            .to.deep.equal({ requested: true, mode: 'video', routes: [] });
        expect(parseQaapCaptureDirective({ content: '[QAAP record: / /checkout]' }))
            .to.deep.equal({ requested: true, mode: 'video', routes: ['/', '/checkout'] });
        // Trailing markdown (e.g. `---` before the evidence block) must not break parsing.
        expect(parseQaapCaptureDirective({ content: 'Listo.\n[QAAP record: /]---' }))
            .to.deep.equal({ requested: true, mode: 'video', routes: ['/'] });
    });

    it('finds every capture directive in a text block', () => {
        expect(findQaapCaptureDirectivesInText('Listo.\n[QAAP capture: /]\n[QAAP record: /pricing]'))
            .to.deep.equal([
                { requested: true, mode: 'image', routes: ['/'], match: '[QAAP capture: /]' },
                { requested: true, mode: 'video', routes: ['/pricing'], match: '[QAAP record: /pricing]' },
            ]);
        expect(textContainsQaapCaptureDirective('sin directiva')).to.equal(false);
    });

    it('builds a video evidence block with per-route findings', () => {
        const markdown = buildQaapVisualVideoMarkdown('/evidence/v.webm', [
            { label: '/', result: { status: 'passed', summary: 'ok', issues: [] } },
            { label: '/checkout', result: { status: 'warning', summary: '1 finding', issues: ['overflow'] } },
        ]);
        expect(markdown.match(/\[QAAP visual verification\]/g)).to.have.length(1);
        expect(markdown).to.contain('Needs fixes');
        expect(markdown).to.contain('Recorded a video tour of 2 pages.');
        expect(markdown).to.contain('- `/checkout`: overflow');
        expect(markdown).to.contain('[QAAP preview video](/evidence/v.webm)');
    });

    it('labels failed render evidence as failed, never ready or passed', () => {
        const markdown = buildQaapVisualVerificationMarkdown('/evidence/failed', {
            status: 'failed',
            readiness: 'failed',
            summary: 'Preview render failed.',
            issues: ['pageerror: fixture boom'],
        });
        expect(markdown).to.contain('Visual verification · Failed');
        expect(markdown).to.contain('pageerror: fixture boom');
        expect(markdown).to.contain(QAAP_VISUAL_REPAIR_REQUIRED_MARKER);
        expect(markdown).to.contain('Re-enter the repair loop');
        expect(markdown).not.to.contain('Visual verification · Passed');
    });

    describe('findQaapVisualVerificationPreviewUrl', () => {
        const passed = { status: 'passed' as const, summary: 'Preview loaded.', issues: [] };
        const failed = { status: 'failed' as const, summary: 'Blank page.', issues: ['Nothing rendered.'] };
        const imageUrl = '/qaap/api/agent-conversations/c1/visual-verifications/e1';

        it('returns the preview link of a passed screenshot, flow or video block', () => {
            const screenshot = buildQaapVisualVerificationMarkdown(imageUrl, passed, '/qaap-preview/abc/');
            const flow = buildQaapVisualFlowMarkdown([{ label: '/', imageUrl, result: passed }], '/qaap-preview/def/');
            const video = buildQaapVisualVideoMarkdown(`${imageUrl}.webm`, [{ label: '/', result: passed }], '/qaap-preview/ghi/');
            expect(findQaapVisualVerificationPreviewUrl([{ role: 'agent', content: `Done.\n\n${screenshot}` }])).to.equal('/qaap-preview/abc/');
            expect(findQaapVisualVerificationPreviewUrl([{ role: 'agent', content: flow }])).to.equal('/qaap-preview/def/');
            expect(findQaapVisualVerificationPreviewUrl([{ role: 'agent', content: video }])).to.equal('/qaap-preview/ghi/');
        });

        it('reads the block from text segments', () => {
            const block = buildQaapVisualVerificationMarkdown(imageUrl, passed, '/qaap-preview/abc/');
            expect(findQaapVisualVerificationPreviewUrl([
                { role: 'agent', content: 'Done.', segments: [{ type: 'text', content: block }] },
            ])).to.equal('/qaap-preview/abc/');
        });

        it('never offers the link of a block that asks for a repair', () => {
            const block = buildQaapVisualVerificationMarkdown(imageUrl, failed, '/qaap-preview/abc/');
            expect(findQaapVisualVerificationPreviewUrl([{ role: 'agent', content: block }])).to.equal(undefined);
        });

        it('only trusts the newest evidence block and ignores image or foreign links', () => {
            const older = buildQaapVisualVerificationMarkdown(imageUrl, passed, '/qaap-preview/old/');
            const newerFailed = buildQaapVisualVerificationMarkdown(imageUrl, failed, '/qaap-preview/new/');
            expect(findQaapVisualVerificationPreviewUrl([
                { role: 'agent', content: older },
                { role: 'user', content: 'again' },
                { role: 'agent', content: newerFailed },
            ])).to.equal(undefined);
            expect(findQaapVisualVerificationPreviewUrl([
                { role: 'agent', content: `${QAAP_VISUAL_VERIFICATION_MARKER}\n![shot](/qaap-preview/img/)\n[docs](https://example.com/)` },
            ])).to.equal(undefined);
            expect(findQaapVisualVerificationPreviewUrl([{ role: 'agent', content: 'no evidence [x](/qaap-preview/abc/)' }])).to.equal(undefined);
        });
    });
});
