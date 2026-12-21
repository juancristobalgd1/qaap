# MCP plugin brand icons

Each file is a lone `<svg>` with only `<path>` children (no scripts, styles, images or external references), inlined into
`src/common/qaap-mcp-plugin-icon-assets.ts` by `npm run sync:mcp-plugin-icons`. The colour is the `fill` attribute of the
`<svg>` element: a brand hex, or `currentColor` for marks that are monochrome (they follow the theme: light on a dark
tile, dark on a light one). Marks are trademarks of their owners and are used only to identify the service.

## Simple Icons (CC0 1.0 for the SVG data)

Fetched from `https://cdn.jsdelivr.net/npm/simple-icons@<version>/icons/<slug>.svg`.

| File | Slug | Package version | Fill |
|---|---|---|---|
| notion.svg | notion | 13.21.0 | currentColor (brand 000000) |
| airtable.svg | airtable | 13.21.0 | 18BFFF |
| asana.svg | asana | 13.21.0 | F06A6A |
| posthog.svg | posthog | 13.21.0 | currentColor (brand 000000) |
| sentry.svg | sentry | 13.21.0 | currentColor (brand 362D59) |
| stripe.svg | stripe | 13.21.0 | 635BFF |
| supabase.svg | supabase | 13.21.0 | 3FCF8E |
| vercel.svg | vercel | 13.21.0 | currentColor (brand 000000) |
| cloudflare.svg | cloudflare | 13.21.0 | F38020 |
| planetscale.svg | planetscale | 13.21.0 | currentColor (brand 000000) |
| atlassian.svg | atlassian | 13.21.0 | 0052CC |
| neon.svg | neon | 16.41.0 | 34D59A |
| snowflake.svg | snowflake | 16.41.0 | 29B5E8 |

`github.svg` (currentColor, brand 181717), `linear`, `slack`, `datadog`, `figma` and `brave` predate this list.

## Official vendor assets (not in Simple Icons)

Taken from the vendor's own website; the backdrop tile of the original was dropped, the width/height were removed and
the shapes were copied verbatim into a clean `<svg>`.

| File | Source | Note |
|---|---|---|
| hex.svg | https://hex.tech/favicon.svg (site favicon) | fill F5C0C0 as published, `fill-rule="evenodd"`; the dark rounded square behind it was dropped |
| exa.svg | https://exa.ai/icon.svg (site icon) | currentColor; the blue square behind the white mark was dropped, the original `transform` is kept |
| composio.svg | https://composio.dev/favicon.svg (site favicon) | fill 31AAFF as published |
| firecrawl.svg | https://firecrawl.dev/logo.svg (site logo) | fill FA5D19 as published |
| context7.svg | https://context7.com/_next/static/immutable/media/context7-logo-dark.2uff47lf7saxy.svg (site logo) | only the 4 paths of the 28x28 mark (viewBox cropped, wordmark and white square dropped); currentColor |
| amplitude.svg | https://framerusercontent.com/images/vqninpQZmsdOKgDIl5C4C1e3Q.svg (asset linked from https://amplitude.com/brand) | currentColor (published as 231F20) |

## Still monograms (no trustworthy official SVG found)

- Granola: the site favicon is a PNG embedded in an SVG wrapper, not vector artwork.
- Honeycomb: the press-kit SVGs that were reachable were other brands' marks; nothing was confirmed as Honeycomb's.

They use the generated monogram of `qaap-work-hub` (`qaap-recommended-mcp-logos.ts`). Snowflake has a mark here but no
Recommended card (its managed MCP servers have a per-account address).
