// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Marks of the Settings → MCP → Recommended cards: our own simple monograms (a coloured shape with the initial),
 * drawn in the vendor's brand colour. They are not the vendors' logos, are bundled here and never fetched, and are
 * built with `createElementNS` from the constants below, so no markup string is ever parsed.
 */

type QaapRecommendedMcpLogoShape = 'circle' | 'square' | 'diamond' | 'hexagon';

interface QaapRecommendedMcpLogoSpec {
    readonly color: string;
    readonly letter: string;
    readonly shape: QaapRecommendedMcpLogoShape;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

const LOGOS: Readonly<Record<string, QaapRecommendedMcpLogoSpec>> = {
    granola: { color: '#5b8c3a', letter: 'G', shape: 'circle' },
    notion: { color: '#2b2b2b', letter: 'N', shape: 'square' },
    airtable: { color: '#18bfff', letter: 'A', shape: 'diamond' },
    linear: { color: '#5e6ad2', letter: 'L', shape: 'circle' },
    asana: { color: '#f06a6a', letter: 'A', shape: 'circle' },
    posthog: { color: '#f54e00', letter: 'P', shape: 'hexagon' },
    amplitude: { color: '#1e61f0', letter: 'A', shape: 'square' },
    hex: { color: '#7c3aed', letter: 'H', shape: 'hexagon' },
    sentry: { color: '#7553ff', letter: 'S', shape: 'diamond' },
    datadog: { color: '#632ca6', letter: 'D', shape: 'hexagon' },
    stripe: { color: '#635bff', letter: 'S', shape: 'square' },
    supabase: { color: '#3ecf8e', letter: 'S', shape: 'hexagon' },
    vercel: { color: '#111111', letter: 'V', shape: 'diamond' },
    cloudflare: { color: '#f6821f', letter: 'C', shape: 'circle' },
    neon: { color: '#00a88f', letter: 'N', shape: 'square' },
    planetscale: { color: '#2a2a2a', letter: 'P', shape: 'circle' },
    atlassian: { color: '#0c66e4', letter: 'A', shape: 'diamond' },
    honeycomb: { color: '#e8a700', letter: 'H', shape: 'hexagon' },
    context7: { color: '#0f766e', letter: 'C', shape: 'square' },
    firecrawl: { color: '#ff5a1f', letter: 'F', shape: 'diamond' },
    exa: { color: '#2563eb', letter: 'E', shape: 'circle' },
};

const FALLBACK: QaapRecommendedMcpLogoSpec = { color: '#6b7280', letter: '?', shape: 'circle' };

const SHAPE_ATTRIBUTES: Readonly<Record<QaapRecommendedMcpLogoShape, readonly [string, Readonly<Record<string, string>>]>> = {
    circle: ['circle', { cx: '12', cy: '12', r: '11' }],
    square: ['rect', { x: '1.5', y: '1.5', width: '21', height: '21', rx: '5' }],
    diamond: ['polygon', { points: '12,0.8 23.2,12 12,23.2 0.8,12' }],
    hexagon: ['polygon', { points: '12,1 21.5,6.5 21.5,17.5 12,23 2.5,17.5 2.5,6.5' }],
};

/** The decorative mark of one catalog entry (`viewBox 0 0 24 24`); the card's text carries the name. */
export function createQaapRecommendedMcpLogo(id: string): SVGSVGElement {
    const spec = LOGOS[id] ?? FALLBACK;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', 'qaap-user-mcp-reco-logo-svg');
    const [tag, attributes] = SHAPE_ATTRIBUTES[spec.shape];
    const shape = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attributes)) {
        shape.setAttribute(key, value);
    }
    shape.setAttribute('fill', spec.color);
    const text = document.createElementNS(SVG_NS, 'text');
    text.setAttribute('x', '12');
    text.setAttribute('y', '16.5');
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('font-size', '13');
    text.setAttribute('font-weight', '700');
    text.setAttribute('font-family', 'system-ui, sans-serif');
    text.setAttribute('fill', '#ffffff');
    text.textContent = spec.letter;
    svg.append(shape, text);
    return svg;
}
