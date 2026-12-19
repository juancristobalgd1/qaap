// *****************************************************************************
// Copyright (C) 2026 Qaap and others.
//
// This program and the accompanying materials are made available under the
// terms of the Eclipse Public License v. 2.0 which is available at
// http://www.eclipse.org/legal/epl-2.0.
//
// This Source Code may also be made available under the following Secondary
// Licenses when the conditions for such availability set forth in the Eclipse
// Public License v. 2.0 are satisfied: GNU General Public License, version 2
// with the GNU Classpath Exception which is available at
// https://www.gnu.org/software/classpath/license.html.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Client-space rectangle of the rendered `<img>` element (`DOMRect`-compatible). */
export interface QaapDeviceFrameBox {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
}

/** Intrinsic size of the streamed frame in device pixels. */
export interface QaapDeviceFrameSize {
    readonly width: number;
    readonly height: number;
}

/** Tap position normalized to the frame (0..1, origin top-left), as sent by `QaapDeviceInputRequest`. */
export interface QaapDeviceFramePoint {
    readonly x: number;
    readonly y: number;
}

/**
 * Pure coordinate math for the Device panel. The image is rendered with `object-fit: contain`, so when the
 * element box and the frame aspect ratio differ the frame is letterboxed inside the box; taps on the bars are
 * outside the device and are dropped.
 */
export namespace QaapDeviceFrameGeometry {

    /** The area of `box` actually covered by the frame when it is fitted with `object-fit: contain`. */
    export function contentBox(box: QaapDeviceFrameBox, natural: QaapDeviceFrameSize | undefined): QaapDeviceFrameBox {
        if (!natural || natural.width <= 0 || natural.height <= 0 || box.width <= 0 || box.height <= 0) {
            return box;
        }
        const scale = Math.min(box.width / natural.width, box.height / natural.height);
        const width = natural.width * scale;
        const height = natural.height * scale;
        return {
            left: box.left + (box.width - width) / 2,
            top: box.top + (box.height - height) / 2,
            width,
            height,
        };
    }

    /**
     * Maps a pointer position (client coordinates) to the frame. Returns `undefined` when the pointer is outside
     * the rendered device (letterbox bars or outside the element).
     */
    export function normalizeTap(
        clientX: number,
        clientY: number,
        box: QaapDeviceFrameBox,
        natural: QaapDeviceFrameSize | undefined
    ): QaapDeviceFramePoint | undefined {
        const content = contentBox(box, natural);
        if (content.width <= 0 || content.height <= 0) {
            return undefined;
        }
        const x = (clientX - content.left) / content.width;
        const y = (clientY - content.top) / content.height;
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
            return undefined;
        }
        return { x: roundToFourDecimals(x), y: roundToFourDecimals(y) };
    }

    function roundToFourDecimals(value: number): number {
        return Math.round(value * 10000) / 10000;
    }
}
