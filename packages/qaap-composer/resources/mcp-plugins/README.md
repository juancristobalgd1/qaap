# MCP plugin brand icons

Single-colour brand marks, each a lone `<svg>` with one `<path>` (no scripts, styles or external references),
inlined into `src/common/qaap-mcp-plugin-icon-assets.ts` by `npm run sync:mcp-plugin-icons`.
The brand colour is the `fill` attribute of the `<svg>` element.

Marks from Simple Icons (https://simpleicons.org, CC0 1.0 for the SVG data; the marks remain trademarks of their owners
and are used only to identify the service). Fetched from `https://cdn.jsdelivr.net/npm/simple-icons@<version>/icons/<slug>.svg`.

| File | Simple Icons slug | Package version | Brand hex |
|---|---|---|---|
| notion.svg | notion | 13.21.0 | 000000 |
| airtable.svg | airtable | 13.21.0 | 18BFFF |
| asana.svg | asana | 13.21.0 | F06A6A |
| posthog.svg | posthog | 13.21.0 | 000000 |
| sentry.svg | sentry | 13.21.0 | 362D59 |
| stripe.svg | stripe | 13.21.0 | 635BFF |
| supabase.svg | supabase | 13.21.0 | 3FCF8E |
| vercel.svg | vercel | 13.21.0 | 000000 |
| cloudflare.svg | cloudflare | 13.21.0 | F38020 |
| planetscale.svg | planetscale | 13.21.0 | 000000 |
| atlassian.svg | atlassian | 13.21.0 | 0052CC |
| neon.svg | neon | 16.41.0 | 34D59A |

`linear`, `slack`, `datadog`, `github`, `figma` and `brave` predate this list.

Recommended MCPs without a Simple Icons mark (Granola, Amplitude, Hex, Honeycomb, Context7, Firecrawl, Exa) keep
their generated monogram (`qaap-work-hub`, `qaap-recommended-mcp-logos.ts`).
