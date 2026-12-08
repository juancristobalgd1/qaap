// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Minimal zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level M, Versions 1–10)
 * for scannable "Continue on phone" deep-link SVGs.
 */

interface QrVersionSpec {
    readonly version: number;
    readonly dataCodewords: number;
    readonly ecCodewordsPerBlock: number;
    readonly blocksGroup1: number;
    readonly dataPerBlock1: number;
    readonly blocksGroup2: number;
    readonly dataPerBlock2: number;
    readonly alignments: readonly number[];
}

// Level M (15% error recovery) specs for Versions 1–10 (up to 213 UTF-8 bytes).
const QR_M_SPECS: readonly QrVersionSpec[] = [
    { version: 1, dataCodewords: 16, ecCodewordsPerBlock: 10, blocksGroup1: 1, dataPerBlock1: 16, blocksGroup2: 0, dataPerBlock2: 0, alignments: [] },
    { version: 2, dataCodewords: 28, ecCodewordsPerBlock: 16, blocksGroup1: 1, dataPerBlock1: 28, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 18] },
    { version: 3, dataCodewords: 44, ecCodewordsPerBlock: 26, blocksGroup1: 1, dataPerBlock1: 44, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 22] },
    { version: 4, dataCodewords: 64, ecCodewordsPerBlock: 18, blocksGroup1: 2, dataPerBlock1: 32, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 26] },
    { version: 5, dataCodewords: 86, ecCodewordsPerBlock: 24, blocksGroup1: 2, dataPerBlock1: 43, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 30] },
    { version: 6, dataCodewords: 108, ecCodewordsPerBlock: 16, blocksGroup1: 4, dataPerBlock1: 27, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 34] },
    { version: 7, dataCodewords: 124, ecCodewordsPerBlock: 18, blocksGroup1: 4, dataPerBlock1: 31, blocksGroup2: 0, dataPerBlock2: 0, alignments: [6, 22, 38] },
    { version: 8, dataCodewords: 154, ecCodewordsPerBlock: 22, blocksGroup1: 2, dataPerBlock1: 38, blocksGroup2: 2, dataPerBlock2: 39, alignments: [6, 24, 42] },
    { version: 9, dataCodewords: 182, ecCodewordsPerBlock: 22, blocksGroup1: 3, dataPerBlock1: 36, blocksGroup2: 2, dataPerBlock2: 37, alignments: [6, 26, 46] },
    { version: 10, dataCodewords: 216, ecCodewordsPerBlock: 26, blocksGroup1: 4, dataPerBlock1: 43, blocksGroup2: 1, dataPerBlock2: 44, alignments: [6, 28, 50] },
];

// Precomputed Version Information (18-bit BCH(18,6)) for versions 7–10.
const VERSION_INFO_BITS: Readonly<Record<number, number>> = {
    7: 0x07c94,
    8: 0x085bc,
    9: 0x09a99,
    10: 0x0a4d3,
};

// Format Information (15-bit BCH(15,5) masked with 0x5412) for ECC Level M (00) and masks 0–7.
const FORMAT_INFO_M: readonly number[] = [
    0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0,
];

function gfMul(a: number, b: number): number {
    let result = 0;
    let x = a;
    let y = b;
    for (let i = 0; i < 8; i++) {
        if ((y & 1) !== 0) {
            result ^= x;
        }
        const hi = (x & 0x80) !== 0;
        x = (x << 1) & 0xff;
        if (hi) {
            x ^= 0x1d;
        }
        y >>= 1;
    }
    return result;
}

function rsGeneratorPoly(degree: number): Uint8Array {
    let poly = new Uint8Array([1]);
    let root = 1;
    for (let i = 0; i < degree; i++) {
        const next = new Uint8Array(poly.length + 1);
        for (let j = 0; j < poly.length; j++) {
            next[j] ^= poly[j];
            next[j + 1] ^= gfMul(poly[j], root);
        }
        poly = next;
        root = gfMul(root, 2);
    }
    return poly;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
    const gen = rsGeneratorPoly(ecCount);
    const rem = new Uint8Array(ecCount);
    for (let i = 0; i < data.length; i++) {
        const factor = data[i] ^ rem[0];
        rem.copyWithin(0, 1);
        rem[ecCount - 1] = 0;
        for (let j = 0; j < ecCount; j++) {
            rem[j] ^= gfMul(gen[j + 1], factor);
        }
    }
    return rem;
}

function selectSpec(byteLength: number): QrVersionSpec {
    for (const spec of QR_M_SPECS) {
        const countBits = spec.version <= 9 ? 8 : 16;
        const capacityBits = spec.dataCodewords * 8;
        if (4 + countBits + byteLength * 8 <= capacityBits) {
            return spec;
        }
    }
    throw new RangeError(`QR payload too long (${byteLength} bytes; max 213 bytes).`);
}

function encodeDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
    const bits: number[] = [];
    const pushBits = (value: number, count: number): void => {
        for (let i = count - 1; i >= 0; i--) {
            bits.push((value >> i) & 1);
        }
    };
    // Byte mode indicator (0100) + character count.
    pushBits(0b0100, 4);
    pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
    for (const b of bytes) {
        pushBits(b, 8);
    }
    const maxBits = spec.dataCodewords * 8;
    const terminator = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < terminator; i++) {
        bits.push(0);
    }
    while (bits.length % 8 !== 0) {
        bits.push(0);
    }
    const codewords = new Uint8Array(spec.dataCodewords);
    let idx = 0;
    for (let i = 0; i < bits.length; i += 8) {
        let byte = 0;
        for (let b = 0; b < 8; b++) {
            byte = (byte << 1) | bits[i + b];
        }
        codewords[idx++] = byte;
    }
    const padBytes = [0xec, 0x11];
    let padIdx = 0;
    while (idx < spec.dataCodewords) {
        codewords[idx++] = padBytes[padIdx % 2];
        padIdx++;
    }
    return codewords;
}

function interleaveBlocks(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
    const dataBlocks: Uint8Array[] = [];
    const ecBlocks: Uint8Array[] = [];
    let offset = 0;
    const pushGroup = (count: number, size: number): void => {
        for (let i = 0; i < count; i++) {
            const slice = data.subarray(offset, offset + size);
            offset += size;
            dataBlocks.push(slice);
            ecBlocks.push(rsComputeEcc(slice, spec.ecCodewordsPerBlock));
        }
    };
    pushGroup(spec.blocksGroup1, spec.dataPerBlock1);
    pushGroup(spec.blocksGroup2, spec.dataPerBlock2);

    const maxDataLen = Math.max(spec.dataPerBlock1, spec.dataPerBlock2);
    const totalLength = data.length + (spec.blocksGroup1 + spec.blocksGroup2) * spec.ecCodewordsPerBlock;
    const out = new Uint8Array(totalLength);
    let pos = 0;
    for (let i = 0; i < maxDataLen; i++) {
        for (const block of dataBlocks) {
            if (i < block.length) {
                out[pos++] = block[i];
            }
        }
    }
    for (let i = 0; i < spec.ecCodewordsPerBlock; i++) {
        for (const block of ecBlocks) {
            out[pos++] = block[i];
        }
    }
    return out;
}

function applyMaskPredicate(mask: number, row: number, col: number): boolean {
    switch (mask) {
        case 0: return (row + col) % 2 === 0;
        case 1: return row % 2 === 0;
        case 2: return col % 3 === 0;
        case 3: return (row + col) % 3 === 0;
        case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
        case 5: return ((row * col) % 2) + ((row * col) % 3) === 0;
        case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
        default: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    }
}

export interface QrMatrix {
    readonly size: number;
    readonly version: number;
    /** Row-major array of 0 (light) / 1 (dark) modules of length `size * size`. */
    readonly modules: Uint8Array;
}

/** Encodes `text` into a QR Code boolean matrix (Byte mode, ECC Level M). */
export function encodeQaapQrMatrix(text: string): QrMatrix {
    const bytes = new TextEncoder().encode(text);
    const spec = selectSpec(bytes.length);
    const size = spec.version * 4 + 17;
    const modules = new Uint8Array(size * size);
    const isFunction = new Uint8Array(size * size);

    const setFunction = (r: number, c: number, dark: boolean): void => {
        if (r < 0 || r >= size || c < 0 || c >= size) {
            return;
        }
        modules[r * size + c] = dark ? 1 : 0;
        isFunction[r * size + c] = 1;
    };

    // Finder patterns + separators.
    const drawFinder = (centerRow: number, centerCol: number): void => {
        for (let dy = -4; dy <= 4; dy++) {
            for (let dx = -4; dx <= 4; dx++) {
                const dist = Math.max(Math.abs(dx), Math.abs(dy));
                const dark = dist !== 2 && dist !== 4;
                setFunction(centerRow + dy, centerCol + dx, dark);
            }
        }
    };
    drawFinder(3, 3);
    drawFinder(3, size - 4);
    drawFinder(size - 4, 3);

    // Timing patterns.
    for (let i = 0; i < size; i++) {
        if (!isFunction[6 * size + i]) {
            setFunction(6, i, i % 2 === 0);
        }
        if (!isFunction[i * size + 6]) {
            setFunction(i, 6, i % 2 === 0);
        }
    }

    // Alignment patterns: every combination except the three that overlap the finder corners. From
    // Version 7 some sit on the timing row/column (e.g. (6, 22)); those are drawn over the timing pattern.
    const first = spec.alignments[0];
    const last = spec.alignments[spec.alignments.length - 1];
    for (const r of spec.alignments) {
        for (const c of spec.alignments) {
            if ((r === first && c === first) || (r === first && c === last) || (r === last && c === first)) {
                continue;
            }
            for (let dy = -2; dy <= 2; dy++) {
                for (let dx = -2; dx <= 2; dx++) {
                    const dist = Math.max(Math.abs(dx), Math.abs(dy));
                    setFunction(r + dy, c + dx, dist !== 1);
                }
            }
        }
    }

    // Reserve format info strips + dark module.
    for (let i = 0; i < 9; i++) {
        if (i !== 6) {
            setFunction(8, i, false);
            setFunction(i, 8, false);
        }
    }
    for (let i = 0; i < 8; i++) {
        setFunction(8, size - 1 - i, false);
        setFunction(size - 1 - i, 8, false);
    }
    setFunction(size - 8, 8, true);

    // Version info for versions >= 7.
    const versionBits = VERSION_INFO_BITS[spec.version];
    if (versionBits !== undefined) {
        for (let i = 0; i < 18; i++) {
            const dark = ((versionBits >> i) & 1) !== 0;
            const a = size - 11 + (i % 3);
            const b = Math.floor(i / 3);
            setFunction(b, a, dark);
            setFunction(a, b, dark);
        }
    }

    // Place interleaved data + ECC codewords in zigzag columns.
    const stream = interleaveBlocks(encodeDataCodewords(bytes, spec), spec);
    let bitIndex = 0;
    const totalBits = stream.length * 8;
    for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) {
            right = 5;
        }
        const upward = ((right + 1) & 2) === 0;
        for (let step = 0; step < size; step++) {
            const row = upward ? size - 1 - step : step;
            for (let dx = 0; dx < 2; dx++) {
                const col = right - dx;
                if (isFunction[row * size + col]) {
                    continue;
                }
                let dark = false;
                if (bitIndex < totalBits) {
                    dark = ((stream[bitIndex >> 3] >> (7 - (bitIndex & 7))) & 1) !== 0;
                    bitIndex++;
                }
                modules[row * size + col] = dark ? 1 : 0;
            }
        }
    }

    const writeFormat = (buf: Uint8Array, mask: number): void => {
        const bits = FORMAT_INFO_M[mask];
        for (let i = 0; i <= 5; i++) {
            buf[8 * size + i] = (bits >> (14 - i)) & 1;
        }
        buf[8 * size + 7] = (bits >> 8) & 1;
        buf[8 * size + 8] = (bits >> 7) & 1;
        buf[7 * size + 8] = (bits >> 6) & 1;
        for (let i = 9; i < 15; i++) {
            buf[(14 - i) * size + 8] = (bits >> (14 - i)) & 1;
        }
        for (let i = 0; i < 8; i++) {
            buf[8 * size + (size - 1 - i)] = (bits >> i) & 1;
        }
        for (let i = 8; i < 15; i++) {
            buf[(size - 15 + i) * size + 8] = (bits >> i) & 1;
        }
        buf[(size - 8) * size + 8] = 1;
    };

    const penaltyScore = (buf: Uint8Array): number => {
        let score = 0;
        // Rule 1: 5+ same-color runs in rows and columns.
        for (let r = 0; r < size; r++) {
            let rowRun = 1;
            let colRun = 1;
            for (let c = 1; c < size; c++) {
                if (buf[r * size + c] === buf[r * size + c - 1]) {
                    rowRun++;
                    if (rowRun === 5) {
                        score += 3;
                    } else if (rowRun > 5) {
                        score += 1;
                    }
                } else {
                    rowRun = 1;
                }
                if (buf[c * size + r] === buf[(c - 1) * size + r]) {
                    colRun++;
                    if (colRun === 5) {
                        score += 3;
                    } else if (colRun > 5) {
                        score += 1;
                    }
                } else {
                    colRun = 1;
                }
            }
        }
        // Rule 2: 2x2 same-color blocks.
        for (let r = 0; r < size - 1; r++) {
            for (let c = 0; c < size - 1; c++) {
                const v = buf[r * size + c];
                if (v === buf[r * size + c + 1] && v === buf[(r + 1) * size + c] && v === buf[(r + 1) * size + c + 1]) {
                    score += 3;
                }
            }
        }
        // Rule 4: dark-module balance.
        let darkCount = 0;
        for (let i = 0; i < buf.length; i++) {
            darkCount += buf[i];
        }
        const percent = (darkCount * 100) / buf.length;
        score += Math.floor(Math.abs(percent - 50) / 5) * 10;
        return score;
    };

    let bestMask = 0;
    let bestScore = Number.POSITIVE_INFINITY;
    let bestModules = modules;
    for (let mask = 0; mask < 8; mask++) {
        const candidate = modules.slice();
        for (let r = 0; r < size; r++) {
            for (let c = 0; c < size; c++) {
                if (!isFunction[r * size + c] && applyMaskPredicate(mask, r, c)) {
                    candidate[r * size + c] ^= 1;
                }
            }
        }
        writeFormat(candidate, mask);
        const score = penaltyScore(candidate);
        if (score < bestScore) {
            bestScore = score;
            bestMask = mask;
            bestModules = candidate;
        }
    }
    void bestMask;
    return { size, version: spec.version, modules: bestModules };
}

/**
 * Renders a crisp monochrome SVG QR code with a 4-module quiet zone so any phone camera can scan
 * it reliably on both light and dark desktop themes.
 */
export function renderQaapQrSvgElement(text: string, doc: Document = document, pixelSize = 192): SVGSVGElement {
    const matrix = encodeQaapQrMatrix(text);
    const quiet = 4;
    const total = matrix.size + quiet * 2;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
    svg.setAttribute('width', String(pixelSize));
    svg.setAttribute('height', String(pixelSize));
    svg.setAttribute('role', 'img');
    svg.setAttribute('shape-rendering', 'crispEdges');

    const bg = doc.createElementNS(ns, 'rect');
    bg.setAttribute('width', String(total));
    bg.setAttribute('height', String(total));
    bg.setAttribute('fill', '#ffffff');
    svg.appendChild(bg);

    const parts: string[] = [];
    for (let r = 0; r < matrix.size; r++) {
        for (let c = 0; c < matrix.size; c++) {
            if (matrix.modules[r * matrix.size + c]) {
                parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
            }
        }
    }
    const path = doc.createElementNS(ns, 'path');
    path.setAttribute('d', parts.join(''));
    path.setAttribute('fill', '#111111');
    svg.appendChild(path);
    return svg;
}
