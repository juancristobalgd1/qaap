// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * The layers of the animated border beam. Each one is pre-painted once and only ever rotated, so the
 * animation runs on the compositor and costs no main-thread work while an agent is working.
 *
 * - `wash`: the soft colour fading in from the edges.
 * - `ring`: the 1px coloured stroke with its white highlight.
 * - `bloom`: the blurred peak that chases the highlight.
 *
 * `spin` is a square rotating about the centre of the layer; `still` counter-rotates inside it, so the
 * colours stay put while the conic window on `spin` sweeps over them. The styles live in the transcript
 * stylesheet (`mobile-workbench-transcript.css`), which only displays the layers while the host works.
 */
export type QaapBorderBeamLayer = 'wash' | 'ring' | 'bloom';

const LAYERS: readonly QaapBorderBeamLayer[] = ['wash', 'ring', 'bloom'];

export interface QaapBorderBeamOptions {
    /** The composer card's beam, which replaces the input panel's while there is a context strip. */
    readonly card?: boolean;
}

/** Appends the beam layers to a host, unless it already has them. */
export function appendQaapBorderBeam(host: HTMLElement, options: QaapBorderBeamOptions = {}): void {
    if (host.querySelector(':scope > .qaap-border-beam-bloom')) {
        return;
    }
    const doc = host.ownerDocument;
    const part = (className: string, ...children: HTMLElement[]): HTMLElement => {
        const element = doc.createElement('div');
        element.className = className;
        element.append(...children);
        return element;
    };
    for (const layer of LAYERS) {
        let className = `qaap-border-beam-layer qaap-border-beam-${layer}`;
        if (options.card) {
            className += layer === 'bloom' ? ' qaap-card-beam qaap-card-beam-bloom' : ' qaap-card-beam';
        }
        const spin = layer === 'bloom'
            ? part('qaap-border-beam-spin')
            : part('qaap-border-beam-spin', part('qaap-border-beam-still'));
        const element = part(className, spin);
        element.setAttribute('aria-hidden', 'true');
        host.append(element);
    }
}

/** Removes the beam layers from a host. */
export function removeQaapBorderBeam(host: HTMLElement): void {
    host.querySelectorAll(':scope > .qaap-border-beam-layer').forEach(layer => layer.remove());
}
