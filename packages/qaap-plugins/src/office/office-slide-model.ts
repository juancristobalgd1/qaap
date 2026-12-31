// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import type { SlideNode } from '@aiden0z/pptx-renderer';

/** Space kept on each side of the slide column, so a frame never touches the viewer edge. */
export const SLIDE_SIDE_GUTTER = 16;
/** Space above the first frame and between frames. */
export const SLIDE_GAP = 24;
/** Width of a thumbnail in the Slides drawer. */
export const THUMBNAIL_WIDTH = 136;

const TITLE_PLACEHOLDERS = new Set(['title', 'ctrTitle']);

/** Scale at which one slide is as wide as the viewer allows; the Fit width mode. */
export function fitWidthScale(viewportWidth: number, slideWidth: number): number {
    return Math.max(1, viewportWidth - 2 * SLIDE_SIDE_GUTTER) / slideWidth;
}

/** Scale at which one slide is as tall as the viewer allows; the Fit page mode. */
export function fitPageScale(viewportHeight: number, slideHeight: number): number {
    return Math.max(1, viewportHeight - 2 * SLIDE_GAP) / slideHeight;
}

export function clampSlideIndex(index: number, count: number): number {
    return Math.min(count - 1, Math.max(0, index));
}

/**
 * The active slide is the last one whose top edge is at or above the reading line. `tops` are in document order.
 * At the bottom of the document the last slide is active, even when its top never reaches the reading line.
 */
export function activeSlideIndex(tops: readonly number[], readingLine: number, atEnd: boolean): number {
    if (atEnd) {
        return tops.length - 1;
    }
    let active = 0;
    tops.forEach((top, index) => {
        if (top <= readingLine) {
            active = index;
        }
    });
    return active;
}

/** The text of the first title placeholder on the slide, or undefined when the slide has no title text. */
export function slideTitle(nodes: readonly SlideNode[]): string | undefined {
    for (const node of nodes) {
        const type = node.placeholder?.type;
        if (node.nodeType !== 'shape' || !type || !TITLE_PLACEHOLDERS.has(type) || !node.textBody) {
            continue;
        }
        const text = node.textBody.paragraphs
            .map((paragraph: { runs: readonly { text: string }[] }) => paragraph.runs.map((run: { text: string }) => run.text).join(''))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (text) {
            return text;
        }
    }
    return undefined;
}
