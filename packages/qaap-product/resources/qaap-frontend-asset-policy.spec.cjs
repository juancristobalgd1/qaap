'use strict';

const { expect } = require('chai');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { injectBootPreloads, injectBootStylesheets, patchIndexForFreshAssets } = require('./qaap-frontend-asset-policy.cjs');

const MOBILE_QUERY = '(max-width: 767px), (pointer: coarse)';

function parseIndex(html, mobile) {
    return new JSDOM(html, {
        runScripts: 'dangerously',
        beforeParse(window) {
            window.matchMedia = query => ({ matches: mobile && query === MOBILE_QUERY });
        },
    });
}

describe('Qaap frontend asset policy', () => {
    const source = [
        '<!doctype html><html><head>',
        '<link rel="stylesheet" href="./bundle.css">',
        '<link href="./bundle.js" rel="modulepreload">',
        '</head><body><script src="./qaap-login-gate.js"></script></body></html>',
    ].join('');

    it('does not expose IDE JS or CSS to an unauthenticated phone document', () => {
        const html = patchIndexForFreshAssets(source, 'test-build');
        const dom = parseIndex(html, true);
        try {
            expect(dom.window.document.querySelector('meta[name="qaap-bundle-css"]')?.getAttribute('content'))
                .to.equal('./bundle.css?qaap-build=test-build');
            expect(dom.window.document.querySelectorAll('link[href*="bundle.css"]')).to.have.length(0);
            expect(dom.window.document.querySelectorAll('link[href*="bundle.js"]')).to.have.length(0);
            expect(dom.window.document.querySelectorAll('link[rel~="modulepreload"]')).to.have.length(0);
            expect(dom.window.document.querySelector('script[src*="qaap-login-gate.js"]')?.getAttribute('src'))
                .to.equal('./qaap-login-gate.js?qaap-build=test-build');
        } finally {
            dom.window.close();
        }
    });

    it('keeps the original bundle stylesheet on desktop while the gate controls bundle JS', () => {
        const html = patchIndexForFreshAssets(source, 'desktop-build');
        const dom = parseIndex(html, false);
        try {
            const stylesheet = dom.window.document.querySelector('link[href*="bundle.css"]');
            expect(stylesheet?.getAttribute('href')).to.equal('./bundle.css?qaap-build=desktop-build');
            expect(dom.window.document.querySelectorAll('link[href*="bundle.css"]')).to.have.length(1);
            const bundlePreload = dom.window.document.querySelector('link[rel~="modulepreload"][href*="bundle.js"]');
            expect(bundlePreload?.getAttribute('href')).to.equal('./bundle.js?qaap-build=desktop-build');
            expect(dom.window.document.querySelectorAll('link[href*="bundle.js"]')).to.have.length(1);
            expect(dom.window.document.querySelectorAll('link[rel~="modulepreload"]')).to.have.length(1);
        } finally {
            dom.window.close();
        }
    });

    it('is idempotent: re-patching an already patched index keeps every inline script valid', () => {
        // The Docker build runs copy-frontend-static twice (bundle:production + an explicit
        // run), and src-gen/frontend/index.html is patched in place, so the second pass sees
        // the escaped link inside the first pass's document.write() string.
        const generated = [
            '<!doctype html><html><head>',
            '<link rel="preload" href="./bundle.css" as="style" onload="this.onload=null;this.rel=\'stylesheet\'">',
            '<noscript><link rel="stylesheet" href="./bundle.css"></noscript>',
            '</head><body><script src="./qaap-login-gate.js"></script></body></html>',
        ].join('');
        const once = patchIndexForFreshAssets(generated, 'first-build');
        const twice = patchIndexForFreshAssets(once, 'second-build');
        for (const [, script] of twice.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
            expect(() => new vm.Script(script)).not.to.throw();
        }
        expect(twice).to.equal(once.replace(/first-build/g, 'second-build'));
        const dom = parseIndex(twice, false);
        try {
            expect(dom.window.document.querySelector('link[rel="preload"][href*="bundle.css"]')?.getAttribute('href'))
                .to.equal('./bundle.css?qaap-build=second-build');
        } finally {
            dom.window.close();
        }
    });

    it('publishes the boot stylesheets once, replacing a previous build\'s list', () => {
        const once = injectBootStylesheets(source, ['chunk-AAA111.css', 'chunk-BBB222.css']);
        const twice = injectBootStylesheets(once, ['chunk-CCC333.css', '../evil.css']);
        expect(twice.match(/qaap-boot-stylesheets/g)).to.have.length(1);
        const dom = parseIndex(twice, true);
        try {
            expect(dom.window.document.querySelector('meta[name="qaap-boot-stylesheets"]')?.getAttribute('content'))
                .to.equal('chunk-CCC333.css');
        } finally {
            dom.window.close();
        }
        expect(injectBootStylesheets(once, [])).to.equal(source);
    });

    it('publishes full and mobile boot chunk preloads once, rejecting invalid paths', () => {
        const once = injectBootPreloads(source, {
            full: ['chunk-AAA111.js', 'chunk-BBB222.js'],
            mobile: ['chunk-MMM111.js'],
        });
        const twice = injectBootPreloads(once, {
            full: ['chunk-CCC333.js', '../evil.js', 'chunk-BAD.js?v=1'],
            mobile: ['chunk-NNN222.js'],
        });
        expect(twice.match(/name="qaap-boot-preloads"/g)).to.have.length(1);
        expect(twice.match(/name="qaap-boot-preloads-mobile"/g)).to.have.length(1);
        const dom = parseIndex(twice, true);
        try {
            expect(dom.window.document.querySelector('meta[name="qaap-boot-preloads"]')?.getAttribute('content'))
                .to.equal('chunk-CCC333.js');
            expect(dom.window.document.querySelector('meta[name="qaap-boot-preloads-mobile"]')?.getAttribute('content'))
                .to.equal('chunk-NNN222.js');
        } finally {
            dom.window.close();
        }
        expect(injectBootPreloads(once, { full: [], mobile: [] })).to.equal(source);
    });
});
