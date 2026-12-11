// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

/**
 * The bubble-chart tooltip of @aiden0z/pptx-renderer returns the OOXML series name as raw HTML. ECharts writes that
 * string into the tooltip, so a series named `<img src=x onerror=...>` would run inside the viewer.
 *
 * scripts/build-office-apps.mjs applies this rewrite to the renderer source while bundling (the same idea as a
 * patch-package patch, without touching node_modules). The renderer's ESM builds name the tooltip parameter differently
 * (`k` in one, `w` in the other), so the pattern captures the variable. The build fails when the renderer contains the
 * tooltip but the pattern matches zero or several times, so a renderer upgrade cannot drop the fix silently.
 */
export const RENDERER_TOOLTIP_PATTERN = /`\$\{(\w+)\.seriesName\}<br\/>x: /g;

/** The vulnerable template as it appears in the renderer source, without the variable. */
export const RENDERER_TOOLTIP_MARKER = '.seriesName}<br/>x: ';

/** The replacement for one match: the same template, with the series name escaped before it reaches ECharts. */
export function rendererTooltipReplacement(variable: string): string {
    return '`${String(' + variable + '.seriesName).replace(/[&<>"\']/g, c => "&#" + c.charCodeAt(0) + ";")}<br/>x: ';
}

/** Reference implementation of the escaping in `rendererTooltipReplacement`; the spec checks the two agree. */
export function escapeTooltipHtml(value: unknown): string {
    return String(value).replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
}
