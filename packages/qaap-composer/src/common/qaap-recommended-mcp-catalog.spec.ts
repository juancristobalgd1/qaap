// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_RECOMMENDED_MCP_CATALOG, QaapRecommendedMcp } from './qaap-recommended-mcp-catalog';

const byId = (id: string) => QAAP_RECOMMENDED_MCP_CATALOG.find(entry => entry.id === id)!;

describe('QAAP_RECOMMENDED_MCP_CATALOG', () => {

    it('has unique ids and names', () => {
        const ids = QAAP_RECOMMENDED_MCP_CATALOG.map(entry => entry.id);
        expect(new Set(ids).size).to.equal(ids.length);
        const names = QAAP_RECOMMENDED_MCP_CATALOG.map(entry => entry.name.toLowerCase());
        expect(new Set(names).size).to.equal(names.length);
    });

    it('uses https for every address and documentation link, with no credentials in them', () => {
        for (const entry of QAAP_RECOMMENDED_MCP_CATALOG) {
            const urls = [entry.url, entry.docsUrl, ...(entry.regions ?? []).map(region => region.url), ...(entry.alternateUrls ?? [])];
            for (const raw of urls) {
                const url = new URL(raw);
                expect(url.protocol, `${entry.id} ${raw}`).to.equal('https:');
                expect(url.username + url.password, `${entry.id} ${raw}`).to.equal('');
            }
            expect(entry.docsUrl, entry.id).to.be.a('string').and.not.equal('');
        }
    });

    it('does not offer servers whose address is generated per user or per account', () => {
        const ids = QAAP_RECOMMENDED_MCP_CATALOG.map(entry => entry.id);
        expect(ids).to.not.include('snowflake');
        // Composio is offered only through its shared Composio Connect address, never a per-session endpoint.
        expect(byId('composio').url).to.equal('https://connect.composio.dev/mcp');
        expect(byId('composio').auth).to.equal('oauth');
    });

    it('starts each regional entry on its own default address, with unique region ids', () => {
        for (const entry of QAAP_RECOMMENDED_MCP_CATALOG.filter(item => item.regions)) {
            expect(entry.regions![0].url, entry.id).to.equal(entry.url);
            const ids = entry.regions!.map(region => region.id);
            expect(new Set(ids).size, entry.id).to.equal(ids.length);
        }
        expect(byId('datadog').regions!.map(region => region.id)).to.deep.equal(['us1', 'eu1', 'us3', 'us5', 'ap1']);
    });
});

describe('QaapRecommendedMcp', () => {

    describe('search', () => {
        it('keeps the whole catalog for an empty query', () => {
            expect(QaapRecommendedMcp.search('  ')).to.equal(QAAP_RECOMMENDED_MCP_CATALOG);
        });

        it('ignores case and accents', () => {
            expect(QaapRecommendedMcp.search('NOTION').map(entry => entry.id)).to.deep.equal(['notion']);
            expect(QaapRecommendedMcp.search('plänetscale').map(entry => entry.id)).to.deep.equal(['planetscale']);
        });

        it('matches part of a name and finds nothing for an unknown one', () => {
            expect(QaapRecommendedMcp.search('lin').map(entry => entry.id)).to.include('linear');
            expect(QaapRecommendedMcp.search('zzzz')).to.deep.equal([]);
        });
    });

    describe('normalizeUrl', () => {
        it('drops the scheme, trailing slash, query and fragment, and lowercases', () => {
            expect(QaapRecommendedMcp.normalizeUrl('https://MCP.Notion.com/mcp/?x=1#a')).to.equal('mcp.notion.com/mcp');
            expect(QaapRecommendedMcp.normalizeUrl('https://mcp.stripe.com/')).to.equal('mcp.stripe.com');
            expect(QaapRecommendedMcp.normalizeUrl('not a url')).to.equal(undefined);
        });
    });

    describe('isInstalled', () => {
        it('matches by normalized address', () => {
            expect(QaapRecommendedMcp.isInstalled(byId('notion'), [{ url: 'https://mcp.notion.com/mcp/?a=b' }])).to.equal(true);
            expect(QaapRecommendedMcp.isInstalled(byId('stripe'), [{ url: 'https://mcp.stripe.com/' }])).to.equal(true);
            expect(QaapRecommendedMcp.isInstalled(byId('notion'), [{ url: 'https://mcp.linear.app/mcp' }])).to.equal(false);
        });

        it('matches any region and the alternate sign-in address', () => {
            expect(QaapRecommendedMcp.isInstalled(byId('datadog'), [{ url: 'https://mcp.ap1.datadoghq.com/v1/mcp' }])).to.equal(true);
            expect(QaapRecommendedMcp.isInstalled(byId('firecrawl'), [{ url: 'https://mcp.firecrawl.dev/v2/mcp' }])).to.equal(true);
        });

        it('matches by name, ignoring case', () => {
            expect(QaapRecommendedMcp.isInstalled(byId('linear'), [{ name: 'LINEAR' }])).to.equal(true);
            expect(QaapRecommendedMcp.isInstalled(byId('linear'), [{ name: 'Other' }])).to.equal(false);
            expect(QaapRecommendedMcp.isInstalled(byId('linear'), [])).to.equal(false);
        });
    });

    describe('prefillOf', () => {
        it('OAuth-only servers offer no token header', () => {
            const prefill = QaapRecommendedMcp.prefillOf(byId('notion'));
            expect(prefill).to.deep.include({ name: 'Notion', url: 'https://mcp.notion.com/mcp', auth: 'oauth' });
            expect(prefill.tokenHeader).to.equal(undefined);
            expect(prefill.regionId).to.equal(undefined);
        });

        it('servers that take a token offer Authorization: Bearer <token>', () => {
            expect(QaapRecommendedMcp.prefillOf(byId('linear')).tokenHeader).to.deep.equal({ name: 'Authorization', placeholder: 'Bearer <token>' });
            expect(QaapRecommendedMcp.prefillOf(byId('context7')).tokenHeader?.name).to.equal('Authorization');
            expect(QaapRecommendedMcp.prefillOf(byId('exa')).tokenHeader?.name).to.equal('x-api-key');
        });

        it('regional servers start on the first region and know the others', () => {
            const prefill = QaapRecommendedMcp.prefillOf(byId('amplitude'));
            expect(prefill.regionId).to.equal('us');
            expect(prefill.regions.map(region => region.id)).to.deep.equal(['us', 'eu']);
            expect(QaapRecommendedMcp.urlFor(byId('amplitude'), 'eu')).to.equal('https://mcp.eu.amplitude.com/mcp');
            expect(QaapRecommendedMcp.urlFor(byId('amplitude'), 'nope')).to.equal('https://mcp.amplitude.com/mcp');
        });
    });
});
