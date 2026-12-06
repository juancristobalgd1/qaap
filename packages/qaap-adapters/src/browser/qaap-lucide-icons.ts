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
