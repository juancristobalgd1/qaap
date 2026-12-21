// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Settings → MCP → Recommended: well-known REMOTE MCP servers (https, run by their vendors) that the Add form can
 * be pre-filled with. This is not the local plugin catalog of the composer (`qaap-mcp-plugin-marketplace-catalog`,
 * which spawns `npx` packages); nothing here runs on the user's machine.
 *
 * Every URL was taken from the vendor's own documentation (`docsUrl`). Servers whose URL is generated per user or per
 * account (Snowflake's managed MCP servers, Composio's per-session endpoints) are deliberately absent: they cannot be
 * offered as a fixed address. Composio is offered through its shared Composio Connect server only.
 */

/** How a server signs the user in. */
export type QaapRecommendedMcpAuth =
    /** OAuth only: the gateway detects it from the 401 of the first check and Connect opens the sign-in page. */
    | 'oauth'
    /** OAuth, or a token in a header (the advanced fields of the form are opened). */
    | 'oauth-or-token'
    /** A token in a header is the default way in (OAuth is on the alternate address). */
    | 'token'
    /** No sign-in needed; an optional API key can go in a header. */
    | 'none';

/** One variant of the same server, by data region. */
export interface QaapRecommendedMcpRegion {
    readonly id: string;
    /** Short label of the selector, as the vendor names it ("US", "EU", "US3"). Not translated. */
    readonly label: string;
    readonly url: string;
}

export interface QaapRecommendedMcpTokenHeader {
    /** Header the token goes in. */
    readonly name: string;
    /** Shape of the value, shown as the placeholder (never a real secret). */
    readonly placeholder: string;
}

export interface QaapRecommendedMcpEntry {
    readonly id: string;
    /** Brand name; not translated. */
    readonly name: string;
    /** Default address (the first region when there are regions). */
    readonly url: string;
    readonly auth: QaapRecommendedMcpAuth;
    /** Present when the server has one address per data region; the first one is the default and equals `url`. */
    readonly regions?: readonly QaapRecommendedMcpRegion[];
    /** The header the token goes in; defaults to `Authorization: Bearer <token>`. */
    readonly tokenHeader?: QaapRecommendedMcpTokenHeader;
    /** Other addresses of the same service (the other sign-in flavour); only used to tell it is already installed. */
    readonly alternateUrls?: readonly string[];
    /** The vendor's documentation of the server. */
    readonly docsUrl: string;
}

const BEARER_HEADER: QaapRecommendedMcpTokenHeader = { name: 'Authorization', placeholder: 'Bearer <token>' };

const region = (id: string, label: string, url: string): QaapRecommendedMcpRegion => ({ id, label, url });

export const QAAP_RECOMMENDED_MCP_CATALOG: readonly QaapRecommendedMcpEntry[] = [
    {
        id: 'granola', name: 'Granola', url: 'https://mcp.granola.ai/mcp', auth: 'oauth',
        docsUrl: 'https://docs.granola.ai/help-center/sharing/integrations/mcp'
    },
    {
        id: 'notion', name: 'Notion', url: 'https://mcp.notion.com/mcp', auth: 'oauth',
        docsUrl: 'https://developers.notion.com/guides/mcp/get-started-with-mcp'
    },
    {
        id: 'airtable', name: 'Airtable', url: 'https://mcp.airtable.com/mcp', auth: 'oauth-or-token',
        docsUrl: 'https://airtable.com/developers/agents/mcp/other'
    },
    {
        id: 'linear', name: 'Linear', url: 'https://mcp.linear.app/mcp', auth: 'oauth-or-token',
        docsUrl: 'https://linear.app/docs/mcp'
    },
    {
        id: 'asana', name: 'Asana', url: 'https://mcp.asana.com/v2/mcp', auth: 'oauth',
        docsUrl: 'https://developers.asana.com/docs/using-asanas-mcp-server'
    },
    {
        id: 'posthog', name: 'PostHog', url: 'https://mcp.posthog.com/mcp', auth: 'oauth-or-token',
        docsUrl: 'https://posthog.com/docs/model-context-protocol'
    },
    {
        id: 'amplitude', name: 'Amplitude', url: 'https://mcp.amplitude.com/mcp', auth: 'oauth',
        regions: [region('us', 'US', 'https://mcp.amplitude.com/mcp'), region('eu', 'EU', 'https://mcp.eu.amplitude.com/mcp')],
        docsUrl: 'https://amplitude.com/docs/amplitude-ai/amplitude-mcp'
    },
    {
        id: 'hex', name: 'Hex', url: 'https://app.hex.tech/mcp', auth: 'oauth',
        regions: [region('us', 'US', 'https://app.hex.tech/mcp'), region('eu', 'EU', 'https://eu.hex.tech/mcp')],
        docsUrl: 'https://learn.hex.tech/docs/api-integrations/mcp-server'
    },
    {
        id: 'sentry', name: 'Sentry', url: 'https://mcp.sentry.dev/mcp', auth: 'oauth',
        docsUrl: 'https://mcp.sentry.dev'
    },
    {
        // Datadog's key-based access needs two headers (API key + application key), which the form's single
        // header pair cannot express: it is offered with OAuth only.
        id: 'datadog', name: 'Datadog', url: 'https://mcp.datadoghq.com/v1/mcp', auth: 'oauth',
        regions: [
            region('us1', 'US1', 'https://mcp.datadoghq.com/v1/mcp'),
            region('eu1', 'EU1', 'https://mcp.datadoghq.eu/v1/mcp'),
            region('us3', 'US3', 'https://mcp.us3.datadoghq.com/v1/mcp'),
            region('us5', 'US5', 'https://mcp.us5.datadoghq.com/v1/mcp'),
            region('ap1', 'AP1', 'https://mcp.ap1.datadoghq.com/v1/mcp'),
        ],
        docsUrl: 'https://docs.datadoghq.com/mcp_server/setup'
    },
    {
        // Composio Connect: the shared remote server of https://docs.composio.dev/docs/composio-connect. It answers 401 with
        // an OAuth protected-resource document, so it signs in with OAuth.
        id: 'composio', name: 'Composio', url: 'https://connect.composio.dev/mcp', auth: 'oauth',
        docsUrl: 'https://docs.composio.dev/docs/composio-connect'
    },
    {
        id: 'stripe', name: 'Stripe', url: 'https://mcp.stripe.com', auth: 'oauth-or-token',
        docsUrl: 'https://docs.stripe.com/mcp'
    },
    {
        id: 'supabase', name: 'Supabase', url: 'https://mcp.supabase.com/mcp', auth: 'oauth-or-token',
        docsUrl: 'https://supabase.com/docs/guides/getting-started/mcp'
    },
    {
        id: 'vercel', name: 'Vercel', url: 'https://mcp.vercel.com', auth: 'oauth',
        docsUrl: 'https://vercel.com/docs/agent-resources/vercel-mcp'
    },
    {
        id: 'cloudflare', name: 'Cloudflare', url: 'https://mcp.cloudflare.com/mcp', auth: 'oauth-or-token',
        docsUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/'
    },
    {
        id: 'neon', name: 'Neon', url: 'https://mcp.neon.tech/mcp', auth: 'oauth-or-token',
        docsUrl: 'https://neon.com/docs/ai/neon-mcp-server'
    },
    {
        id: 'planetscale', name: 'PlanetScale', url: 'https://mcp.pscale.dev/mcp/planetscale', auth: 'oauth-or-token',
        docsUrl: 'https://planetscale.com/docs/connect/mcp'
    },
    {
        id: 'atlassian', name: 'Atlassian', url: 'https://mcp.atlassian.com/v2/mcp', auth: 'oauth',
        docsUrl: 'https://support.atlassian.com/atlassian-rovo-mcp-server/docs/getting-started-with-the-atlassian-remote-mcp-server/'
    },
    {
        id: 'honeycomb', name: 'Honeycomb', url: 'https://mcp.honeycomb.io/mcp', auth: 'oauth-or-token',
        regions: [region('us', 'US', 'https://mcp.honeycomb.io/mcp'), region('eu', 'EU', 'https://mcp.eu1.honeycomb.io/mcp')],
        docsUrl: 'https://docs.honeycomb.io/integrations/mcp/configuration-guide'
    },
    {
        id: 'context7', name: 'Context7', url: 'https://mcp.context7.com/mcp', auth: 'token',
        alternateUrls: ['https://mcp.context7.com/mcp/oauth'],
        docsUrl: 'https://context7.com/docs/resources/all-clients'
    },
    {
        id: 'firecrawl', name: 'Firecrawl', url: 'https://mcp.firecrawl.dev/v2/mcp-oauth', auth: 'oauth',
        alternateUrls: ['https://mcp.firecrawl.dev/v2/mcp'],
        docsUrl: 'https://docs.firecrawl.dev/mcp-server'
    },
    {
        id: 'exa', name: 'Exa', url: 'https://mcp.exa.ai/mcp', auth: 'none',
        tokenHeader: { name: 'x-api-key', placeholder: '<api key>' },
        docsUrl: 'https://docs.exa.ai/reference/exa-mcp'
    },
];

/** Search, address matching and form pre-fill for {@link QAAP_RECOMMENDED_MCP_CATALOG}. */
export namespace QaapRecommendedMcp {

    /** What the Add form is opened with. */
    export interface Prefill {
        readonly name: string;
        readonly url: string;
        readonly auth: QaapRecommendedMcpAuth;
        readonly regions: readonly QaapRecommendedMcpRegion[];
        /** The selected region, when there are regions. */
        readonly regionId?: string;
        /** Header to offer in the advanced fields; absent for OAuth-only servers. */
        readonly tokenHeader?: QaapRecommendedMcpTokenHeader;
    }

    /** Lower case without accents, so "Sentrý" and "SENTRY" both find Sentry. */
    export function normalizeText(text: string): string {
        return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    }

    /** Entries whose name (or id) contains every word of the query; an empty query keeps them all, in catalog order. */
    export function search(query: string, catalog: readonly QaapRecommendedMcpEntry[] = QAAP_RECOMMENDED_MCP_CATALOG): readonly QaapRecommendedMcpEntry[] {
        const words = normalizeText(query).split(/\s+/).filter(word => word.length > 0);
        if (words.length === 0) {
            return catalog;
        }
        return catalog.filter(entry => {
            const haystack = `${normalizeText(entry.name)} ${entry.id}`;
            return words.every(word => haystack.includes(word));
        });
    }

    /**
     * Host plus path without a trailing slash, query or fragment, in lower case; the scheme is ignored. Two spellings
     * of the same server address compare equal. `undefined` when the text is not a URL.
     */
    export function normalizeUrl(raw: string): string | undefined {
        let url: URL;
        try {
            url = new URL(raw.trim());
        } catch {
            return undefined;
        }
        if (!url.hostname) {
            return undefined;
        }
        const path = url.pathname.replace(/\/+$/, '');
        return `${url.hostname.toLowerCase()}${path.toLowerCase()}`;
    }

    /** Every address that means this entry: the default, each region and the alternates. */
    export function addressesOf(entry: QaapRecommendedMcpEntry): readonly string[] {
        const all = [entry.url, ...(entry.regions ?? []).map(item => item.url), ...(entry.alternateUrls ?? [])];
        return all.map(normalizeUrl).filter((value): value is string => value !== undefined);
    }

    /** An installed server is the entry when its address (normalized) is one of the entry's, or its name is the entry's. */
    export function isInstalled(entry: QaapRecommendedMcpEntry, installed: ReadonlyArray<{ readonly name?: string; readonly url?: string }>): boolean {
        const addresses = new Set(addressesOf(entry));
        const name = normalizeText(entry.name);
        return installed.some(server => {
            const address = server.url ? normalizeUrl(server.url) : undefined;
            return (address !== undefined && addresses.has(address)) || (!!server.name && normalizeText(server.name) === name);
        });
    }

    /** The URL of a region of the entry, or the default one when the id is unknown. */
    export function urlFor(entry: QaapRecommendedMcpEntry, regionId?: string): string {
        return entry.regions?.find(item => item.id === regionId)?.url ?? entry.url;
    }

    export function prefillOf(entry: QaapRecommendedMcpEntry, regionId?: string): Prefill {
        const regions = entry.regions ?? [];
        const selected = regions.find(item => item.id === regionId) ?? regions[0];
        return {
            name: entry.name,
            url: selected?.url ?? entry.url,
            auth: entry.auth,
            regions,
            ...(selected && { regionId: selected.id }),
            ...(entry.auth !== 'oauth' && { tokenHeader: entry.tokenHeader ?? BEARER_HEADER }),
        };
    }
}
