// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

function svgEl(tag: string, attrs: Record<string, string>): SVGElement {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) {
        el.setAttribute(key, value);
    }
    return el;
}

function createLucideSvg(paths: string[]): SVGSVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
        svg.append(svgEl('path', { d }));
    }
    return svg;
}

/** lucide-plus (20px, 1.75 stroke) — Work Hub header menu whose first entry is "New task". */
export function createWorkHubAddActionsIcon(): SVGSVGElement {
    const svg = createLucideSvg([
        'M5 12h14',
        'M12 5v14',
    ]);
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '20');
    svg.setAttribute('stroke-width', '1.75');
    svg.classList.add('icon');
    return svg;
}

/** lucide-folders — two stacked folders: the Files view's show/hide file tree toggle. */
export function createLucideFoldersIcon(): SVGSVGElement {
    const svg = createLucideSvg([
        'M20 17a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3.9a2 2 0 0 1-1.69-.9l-.81-1.2a2 2 0 0 0-1.67-.9H8a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2Z',
        'M2 8v11a2 2 0 0 0 2 2h14',
    ]);
    svg.setAttribute('stroke-width', '1.75');
    return svg;
}

/** lucide-arrow-up-right — open in new browser tab. */
export function createLucideArrowUpRightIcon(): SVGSVGElement {
    return createLucideSvg([
        'M7 7h10v10',
        'M7 17 17 7',
    ]);
}

/** lucide-message-circle — chats (the same bubble as the Chat view). */
export function createLucideMessageCircleIcon(): SVGSVGElement {
    return createLucideSvg([
        'M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719',
    ]);
}

/** lucide-command — commands (the ⌘ key). */
export function createLucideCommandIcon(): SVGSVGElement {
    return createLucideSvg([
        'M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3',
    ]);
}

function appendLucideCircles(svg: SVGSVGElement, circles: ReadonlyArray<readonly [number, number, number]>): SVGSVGElement {
    for (const [cx, cy, r] of circles) {
        svg.append(svgEl('circle', { cx: String(cx), cy: String(cy), r: String(r) }));
    }
    return svg;
}

/** lucide-calendar-clock — Automations (scheduled tasks). */
export function createLucideCalendarClockIcon(): SVGSVGElement {
    return appendLucideCircles(createLucideSvg([
        'M16 14v2.2l1.6 1',
        'M16 2v4',
        'M21 7.5V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h3.5',
        'M3 10h5',
        'M8 2v4',
    ]), [[16, 16, 6]]);
}

/** lucide-target — a brief that aims at the day's work. */
export function createLucideTargetIcon(): SVGSVGElement {
    return appendLucideCircles(createLucideSvg([]), [[12, 12, 10], [12, 12, 6], [12, 12, 2]]);
}

/** lucide-activity — a pulse line (risk scans, health checks). */
export function createLucideActivityIcon(): SVGSVGElement {
    return createLucideSvg([
        'M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2',
    ]);
}

/** lucide-file-text — a written document (release notes). */
export function createLucideFileTextIcon(): SVGSVGElement {
    return createLucideSvg([
        'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z',
        'M14 2v4a2 2 0 0 0 2 2h4',
        'M10 9H8',
        'M16 13H8',
        'M16 17H8',
    ]);
}

/** lucide-list — a checklist of items (documentation sync). */
export function createLucideListIcon(): SVGSVGElement {
    return createLucideSvg([
        'M3 12h.01',
        'M3 18h.01',
        'M3 6h.01',
        'M8 12h13',
        'M8 18h13',
        'M8 6h13',
    ]);
}

/** lucide-arrow-up-down — sort / reorder indicator. */
export function createLucideSortIcon(): SVGSVGElement {
    return createLucideSvg([
        'm21 16-4 4-4-4',
        'M17 20V4',
        'm3 8 4-4 4 4',
        'M7 4v16',
    ]);
}

/**
 * Filled vertical ellipsis for Work Hub overflow menus.
 * Target: Cursor web sprite `sprites-core-c728a27e.svg#644ce5` (20×20, fill=currentColor).
 * The sprite CDN is auth-gated (public fetch returns HTML); inline filled dots match reference sizing.
 */
export function createWorkHubMoreActionsIcon(): SVGSVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 20 20');
    svg.setAttribute('width', '20');
    svg.setAttribute('height', '20');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('icon');
    for (const cy of ['5', '10', '15']) {
        svg.append(svgEl('circle', { cx: '10', cy, r: '1.5' }));
    }
    return svg;
}

/** 2×3 six-dot grid for a top-level working agent row (Cursor Working panel). */
export function createWorkHubWorkingParentIcon(): SVGSVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add(
        'icon',
        'theia-mobile-sticky-composer-working-agents-parent-icon',
        'theia-mod-working-loader',
    );
    const dots: Array<[number, number]> = [
        [5, 3],
        [11, 3],
        [5, 8],
        [11, 8],
        [5, 13],
        [11, 13],
    ];
    dots.forEach(([cx, cy], index) => {
        const circle = svgEl('circle', { cx: String(cx), cy: String(cy), r: '1.35' });
        circle.classList.add('qaap-working-loader-dot');
        circle.style.setProperty('--qaap-working-loader-i', String(index));
        svg.append(circle);
    });
    return svg;
}

/**
 * L-shaped / tree-connector glyph for a nested subagent row in the Working popover.
 * Three dots: vertical stem + rightward foot (Cursor child affordance).
 */
export function createWorkHubWorkingChildIcon(): SVGSVGElement {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('icon', 'theia-mobile-sticky-composer-working-agents-child-icon');
    const dots: Array<[number, number]> = [
        [5, 3.5],
        [5, 8],
        [5, 12.5],
        [10.5, 12.5],
    ];
    for (const [cx, cy] of dots) {
        svg.append(svgEl('circle', { cx: String(cx), cy: String(cy), r: '1.35' }));
    }
    return svg;
}
