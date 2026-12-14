// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    QAAP_AGENT_ATTACHMENT_DOWNSCALE_LONG_EDGE,
    QAAP_AGENT_ATTACHMENT_MAX_IMAGE_BYTES,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import { resolveImageAttachmentMimeType } from '../common/qaap-sticky-composer-attachment-utils';

/** Types the client may re-encode. GIF stays as it is (animation), SVG is never an image for the agent. */
const DOWNSCALABLE_MIME_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];

/** Second attempt when the first re-encode is still over the cap: a smaller edge and a lower quality. */
const RETRY_LONG_EDGE = 1600;
const FIRST_QUALITY = 0.85;
const RETRY_QUALITY = 0.75;

export interface ComposerImageDownscaleResult {
    readonly blob: Blob;
    readonly name: string;
}

/**
 * Pixel size an image is drawn at so its long edge is at most `longEdge`, keeping the aspect ratio. An image already
 * within the edge keeps its size.
 */
export function computeComposerImageDownscaleSize(
    width: number,
    height: number,
    longEdge: number,
): { readonly width: number; readonly height: number } {
    const longest = Math.max(width, height);
    if (longest <= longEdge) {
        return { width, height };
    }
    const scale = longEdge / longest;
    return {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
    };
}

/** The file name a re-encoded JPEG carries: the original base name with a `.jpg` extension. */
export function composerDownscaledImageName(fileName: string): string {
    const trimmed = fileName.trim();
    const dot = trimmed.lastIndexOf('.');
    const base = dot > 0 ? trimmed.slice(0, dot) : trimmed;
    return `${base || 'image'}.jpg`;
}

/** True when the file is an image type the client may re-encode and it is over the per-image cap. */
export function isComposerImageDownscaleCandidate(file: { readonly name: string; readonly type: string; readonly size: number }): boolean {
    if (file.size <= QAAP_AGENT_ATTACHMENT_MAX_IMAGE_BYTES) {
        return false;
    }
    return DOWNSCALABLE_MIME_TYPES.includes(resolveImageAttachmentMimeType(file.name, file.type));
}

/**
 * Makes an over-cap image fit the per-image upload cap by re-encoding it as JPEG at a smaller long edge. Anything
 * else (within the cap, GIF, SVG, undecodable, still too large after the retry) returns the original, so the server
 * answers with its own 413 and the chip shows that error.
 */
export async function downscaleComposerImageForUpload(file: Blob, fileName: string): Promise<ComposerImageDownscaleResult> {
    const original: ComposerImageDownscaleResult = { blob: file, name: fileName };
    if (!isComposerImageDownscaleCandidate({ name: fileName, type: file.type, size: file.size })) {
        return original;
    }
    const attempts: ReadonlyArray<{ readonly longEdge: number; readonly quality: number }> = [
        { longEdge: QAAP_AGENT_ATTACHMENT_DOWNSCALE_LONG_EDGE, quality: FIRST_QUALITY },
        { longEdge: RETRY_LONG_EDGE, quality: RETRY_QUALITY },
    ];
    for (const attempt of attempts) {
        let encoded: Blob | undefined;
        try {
            encoded = await reencodeAsJpeg(file, attempt.longEdge, attempt.quality);
        } catch {
            return original;
        }
        if (encoded && encoded.size <= QAAP_AGENT_ATTACHMENT_MAX_IMAGE_BYTES) {
            return { blob: encoded, name: composerDownscaledImageName(fileName) };
        }
    }
    return original;
}

/** Decodes `file`, draws it at the target size on an opaque white canvas and encodes it as JPEG. */
async function reencodeAsJpeg(file: Blob, longEdge: number, quality: number): Promise<Blob | undefined> {
    const source = await decodeImage(file);
    try {
        const size = computeComposerImageDownscaleSize(source.width, source.height, longEdge);
        const canvas = document.createElement('canvas');
        canvas.width = size.width;
        canvas.height = size.height;
        const context = canvas.getContext('2d');
        if (!context) {
            return undefined;
        }
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, size.width, size.height);
        context.drawImage(source.drawable, 0, 0, size.width, size.height);
        return await new Promise<Blob | undefined>(resolve => {
            canvas.toBlob(blob => resolve(blob ?? undefined), 'image/jpeg', quality);
        });
    } finally {
        source.release();
    }
}

interface DecodedImage {
    readonly drawable: CanvasImageSource;
    readonly width: number;
    readonly height: number;
    release(): void;
}

/**
 * Decodes with `createImageBitmap`, honouring the EXIF orientation so a rotated phone photo is not re-encoded sideways.
 * Exported so the option is pinned by a spec (the canvas path itself cannot run under mocha).
 */
export function decodeComposerImageBitmap(file: Blob): Promise<ImageBitmap> {
    return createImageBitmap(file, { imageOrientation: 'from-image' });
}

/** `createImageBitmap` when the browser has it, else an `<img>` over an object URL. */
async function decodeImage(file: Blob): Promise<DecodedImage> {
    if (typeof createImageBitmap === 'function') {
        const bitmap = await decodeComposerImageBitmap(file);
        return { drawable: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    }
    const url = URL.createObjectURL(file);
    try {
        const image = new Image();
        image.src = url;
        await image.decode();
        return {
            drawable: image,
            width: image.naturalWidth,
            height: image.naturalHeight,
            release: () => URL.revokeObjectURL(url),
        };
    } catch (error) {
        URL.revokeObjectURL(url);
        throw error;
    }
}
