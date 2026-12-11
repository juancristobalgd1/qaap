// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { SlideNode } from '@aiden0z/pptx-renderer';
import { expect } from 'chai';
import { activeSlideIndex, clampSlideIndex, fitPageScale, fitWidthScale, slideTitle, SLIDE_GAP, SLIDE_SIDE_GUTTER } from './office-slide-model';

function shape(type: string | undefined, paragraphs: string[][]): SlideNode {
    return {
        nodeType: 'shape',
        placeholder: type ? { type } : undefined,
        textBody: { paragraphs: paragraphs.map(runs => ({ runs: runs.map(text => ({ text })), level: 0 })) },
    } as unknown as SlideNode;
}

describe('office slide model', () => {
    describe('fit scales', () => {
        it('fits the slide width inside the side gutters', () => {
            expect(fitWidthScale(800, 960)).to.equal((800 - 2 * SLIDE_SIDE_GUTTER) / 960);
        });

        it('fits the slide height inside the gaps', () => {
            expect(fitPageScale(600, 540)).to.equal((600 - 2 * SLIDE_GAP) / 540);
        });

        it('keeps a positive scale for a zero-width viewer', () => {
            expect(fitWidthScale(0, 960)).to.equal(1 / 960);
        });
    });

    describe('activeSlideIndex', () => {
        const tops = [24, 300, 576, 852];

        it('returns the last slide whose top is at or above the reading line', () => {
            expect(activeSlideIndex(tops, 300, false)).to.equal(1);
            expect(activeSlideIndex(tops, 299, false)).to.equal(0);
        });

        it('keeps the first slide active before any top is reached', () => {
            expect(activeSlideIndex(tops, 0, false)).to.equal(0);
        });

        it('makes the last slide active at the bottom of the document', () => {
            expect(activeSlideIndex(tops, 0, true)).to.equal(3);
        });
    });

    describe('clampSlideIndex', () => {
        it('keeps the index inside the deck', () => {
            expect(clampSlideIndex(-1, 4)).to.equal(0);
            expect(clampSlideIndex(9, 4)).to.equal(3);
            expect(clampSlideIndex(2, 4)).to.equal(2);
        });
    });

    describe('slideTitle', () => {
        it('uses the first title placeholder and joins its paragraphs', () => {
            const nodes = [
                shape('body', [['Body']]),
                shape('title', [['Del IDE', ' '], ['al ADE']]),
                shape('ctrTitle', [['Other']]),
            ];
            expect(slideTitle(nodes)).to.equal('Del IDE al ADE');
        });

        it('accepts the centred title placeholder', () => {
            expect(slideTitle([shape('ctrTitle', [['Cover']])])).to.equal('Cover');
        });

        it('returns undefined without a title or with an empty one', () => {
            expect(slideTitle([shape('body', [['Body']])])).to.equal(undefined);
            expect(slideTitle([shape('title', [['   ']])])).to.equal(undefined);
            expect(slideTitle([])).to.equal(undefined);
        });

        it('ignores placeholders that are not shapes', () => {
            const picture = { nodeType: 'picture', placeholder: { type: 'title' } } as unknown as SlideNode;
            expect(slideTitle([picture])).to.equal(undefined);
        });
    });
});
