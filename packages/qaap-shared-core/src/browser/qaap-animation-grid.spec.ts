// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { alignQaapAnimationsToGrid } from './qaap-animation-grid';

describe('alignQaapAnimationsToGrid', () => {
    function harness(): { fire(name: string, animations: { animationName: string; startTime: number }[]): void; stop(): void } {
        let listener: ((event: unknown) => void) | undefined;
        const doc = {
            addEventListener: (_type: string, added: (event: unknown) => void) => { listener = added; },
            removeEventListener: () => { listener = undefined; },
        } as unknown as Document;
        const stop = alignQaapAnimationsToGrid(doc);
        return {
            stop,
            fire: (animationName, animations) => listener?.({ animationName, target: { getAnimations: () => animations } }),
        };
    }

    it('puts grid animations on the timeline origin, whenever they started', () => {
        const spin = { animationName: 'qaap-border-beam-spin', startTime: 1234.5 };
        const other = { animationName: 'qaap-border-beam-fade-in', startTime: 1234.5 };
        harness().fire('qaap-border-beam-spin', [spin, other]);
        expect(spin.startTime).to.equal(0);
        expect(other.startTime).to.equal(1234.5);
    });

    it('leaves every other animation alone, and stops when asked', () => {
        const animation = { animationName: 'theia-some-transition', startTime: 42 };
        const grid = harness();
        grid.fire('theia-some-transition', [animation]);
        expect(animation.startTime).to.equal(42);
        const spin = { animationName: 'qaap-border-beam-spin', startTime: 7 };
        grid.stop();
        grid.fire('qaap-border-beam-spin', [spin]);
        expect(spin.startTime).to.equal(7);
    });
});
