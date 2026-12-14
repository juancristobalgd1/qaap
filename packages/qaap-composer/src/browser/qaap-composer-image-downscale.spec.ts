// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_AGENT_ATTACHMENT_MAX_IMAGE_BYTES } from '@theia/qaap-shared-core/lib/common/qaap-agent-attachment-contract';
import {
    composerDownscaledImageName,
    computeComposerImageDownscaleSize,
    decodeComposerImageBitmap,
    downscaleComposerImageForUpload,
    isComposerImageDownscaleCandidate,
} from './qaap-composer-image-downscale';

const OVER_CAP = QAAP_AGENT_ATTACHMENT_MAX_IMAGE_BYTES + 1;

describe('qaap-composer-image-downscale', () => {
    describe('computeComposerImageDownscaleSize', () => {
        it('scales the long edge down to the target and keeps the aspect ratio', () => {
            expect(computeComposerImageDownscaleSize(4000, 3000, 2000)).to.deep.equal({ width: 2000, height: 1500 });
            expect(computeComposerImageDownscaleSize(500, 4000, 1600)).to.deep.equal({ width: 200, height: 1600 });
        });

        it('keeps an image already within the long edge at its size', () => {
            expect(computeComposerImageDownscaleSize(1000, 500, 2000)).to.deep.equal({ width: 1000, height: 500 });
            expect(computeComposerImageDownscaleSize(2000, 2000, 2000)).to.deep.equal({ width: 2000, height: 2000 });
        });

        it('never drops a side below one pixel', () => {
            expect(computeComposerImageDownscaleSize(1, 10000, 100)).to.deep.equal({ width: 1, height: 100 });
        });
    });

    describe('composerDownscaledImageName', () => {
        it('rewrites the extension to .jpg and keeps the rest of the name', () => {
            expect(composerDownscaledImageName('screen.final.png')).to.equal('screen.final.jpg');
            expect(composerDownscaledImageName('photo.webp')).to.equal('photo.jpg');
        });

        it('adds .jpg to a name without an extension and falls back for an empty name', () => {
            expect(composerDownscaledImageName('photo')).to.equal('photo.jpg');
            expect(composerDownscaledImageName('  ')).to.equal('image.jpg');
        });
    });

    describe('isComposerImageDownscaleCandidate', () => {
        it('is false for an image within the cap', () => {
            expect(isComposerImageDownscaleCandidate({ name: 'a.png', type: 'image/png', size: 1024 })).to.equal(false);
        });

        it('is true for an over-cap png, jpeg or webp, also when only the name tells the type', () => {
            expect(isComposerImageDownscaleCandidate({ name: 'a.png', type: 'image/png', size: OVER_CAP })).to.equal(true);
            expect(isComposerImageDownscaleCandidate({ name: 'a.jpg', type: 'image/jpeg', size: OVER_CAP })).to.equal(true);
            expect(isComposerImageDownscaleCandidate({ name: 'shot.webp', type: '', size: OVER_CAP })).to.equal(true);
        });

        it('is false for an over-cap gif or svg, which are left alone', () => {
            expect(isComposerImageDownscaleCandidate({ name: 'anim.gif', type: 'image/gif', size: OVER_CAP })).to.equal(false);
            expect(isComposerImageDownscaleCandidate({ name: 'logo.svg', type: 'image/svg+xml', size: OVER_CAP })).to.equal(false);
        });
    });

    describe('decodeComposerImageBitmap', () => {
        const globals = globalThis as unknown as { createImageBitmap?: unknown };
        const original = globals.createImageBitmap;
        afterEach(() => {
            globals.createImageBitmap = original;
        });

        it('decodes with imageOrientation "from-image" so EXIF rotation is applied', async () => {
            const calls: Array<{ readonly file: unknown; readonly options: unknown }> = [];
            const bitmap = { width: 10, height: 20, close: () => undefined };
            globals.createImageBitmap = async (file: unknown, options: unknown) => {
                calls.push({ file, options });
                return bitmap;
            };
            const file = new Blob(['x'], { type: 'image/jpeg' });

            const result = await decodeComposerImageBitmap(file);

            expect(result as unknown).to.equal(bitmap);
            expect(calls).to.have.length(1);
            expect(calls[0].file).to.equal(file);
            expect(calls[0].options).to.deep.equal({ imageOrientation: 'from-image' });
        });
    });

    describe('downscaleComposerImageForUpload', () => {
        it('returns the very same blob and name when the image is within the cap', async () => {
            const file = new Blob(['small'], { type: 'image/png' });

            const result = await downscaleComposerImageForUpload(file, 'small.png');

            expect(result.blob).to.equal(file);
            expect(result.name).to.equal('small.png');
        });

        it('returns the original for an over-cap gif without trying to decode it', async () => {
            const file = new Blob([new Uint8Array(OVER_CAP)], { type: 'image/gif' });

            const result = await downscaleComposerImageForUpload(file, 'anim.gif');

            expect(result.blob).to.equal(file);
            expect(result.name).to.equal('anim.gif');
        });

        it('returns the original when an over-cap png cannot be decoded (no canvas in this environment)', async () => {
            const file = new Blob([new Uint8Array(OVER_CAP)], { type: 'image/png' });

            const result = await downscaleComposerImageForUpload(file, 'huge.png');

            expect(result.blob).to.equal(file);
            expect(result.name).to.equal('huge.png');
        });
    });
});
