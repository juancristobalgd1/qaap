// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { QAAP_RECOMMENDED_MCP_CATALOG } from '../common/qaap-recommended-mcp-catalog';
import { createQaapMcpMark, findQaapMcpBrandSvg, resolveQaapMcpIconId } from './qaap-recommended-mcp-logos';

disableImportJSDOM();

describe('qaap-recommended-mcp-logos', () => {

    useSuiteJSDOM();

    const MONOGRAM_ONLY = ['granola', 'amplitude', 'hex', 'honeycomb', 'context7', 'firecrawl', 'exa'];

    it('has a brand mark for every catalog entry except the ones without an official mark', () => {
        for (const entry of QAAP_RECOMMENDED_MCP_CATALOG) {
            expect(findQaapMcpBrandSvg(entry.id) !== undefined, entry.id).to.equal(!MONOGRAM_ONLY.includes(entry.id));
        }
    });

    it('brand marks are a single clean svg', () => {
        for (const entry of QAAP_RECOMMENDED_MCP_CATALOG) {
            const svg = findQaapMcpBrandSvg(entry.id);
            if (svg) {
                expect(svg.match(/<svg/g)?.length, entry.id).to.equal(1);
                expect(svg, entry.id).to.not.match(/<script|href=|<image|<style|on\w+=/i);
            }
        }
    });

    it('renders the brand mark for known ids and a monogram (with the initial) otherwise', () => {
        const brand = createQaapMcpMark('notion', 'Notion');
        expect(brand.classList.contains('theia-mod-branded')).to.equal(true);
        expect(brand.querySelector('svg path')).to.not.equal(null);
        const mono = createQaapMcpMark('my-own-server', 'Zeta');
        expect(mono.classList.contains('theia-mod-branded')).to.equal(false);
        expect(mono.textContent).to.equal('Z');
        expect(createQaapMcpMark('exa', 'Exa').textContent).to.equal('E');
    });

    it('resolves a server to its catalog entry by address or name, else to its lower-cased name', () => {
        expect(resolveQaapMcpIconId({ name: 'Mine', url: 'https://mcp.notion.com/mcp/' })).to.equal('notion');
        expect(resolveQaapMcpIconId({ name: 'Linear' })).to.equal('linear');
        expect(resolveQaapMcpIconId({ name: 'Slack' })).to.equal('slack');
        expect(findQaapMcpBrandSvg('slack')).to.not.equal(undefined);
        expect(resolveQaapMcpIconId({ name: 'Custom Thing' })).to.equal('custom thing');
    });
});
