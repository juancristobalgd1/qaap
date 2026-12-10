// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import { addOfficePager, startOfficeViewer } from './viewer';

declare const QAAP_PDF_WORKER: string;
declare const QAAP_PDF_CMAPS: Readonly<Record<string, string>>;
declare const QAAP_PDF_FONTS: Readonly<Record<string, string>>;

const workerUrl = URL.createObjectURL(new Blob([QAAP_PDF_WORKER], { type: 'text/javascript' }));
GlobalWorkerOptions.workerSrc = workerUrl;
window.addEventListener('pagehide', () => URL.revokeObjectURL(workerUrl), { once: true });

function resource(assets: Readonly<Record<string, string>>, name: string): Uint8Array {
    if (!Object.hasOwn(assets, name)) {
        throw new Error('Unknown bundled PDF resource');
    }
    return Uint8Array.from(atob(assets[name]), character => character.charCodeAt(0));
}

class CMapReader {
    async fetch({ name }: { name: string }): Promise<{ cMapData: Uint8Array; isCompressed: boolean }> {
        return { cMapData: resource(QAAP_PDF_CMAPS, `${name}.bcmap`), isCompressed: true };
    }
}

class StandardFontReader {
    async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
        return resource(QAAP_PDF_FONTS, filename);
    }
}

startOfficeViewer({
    async open(file, viewport, controls) {
        const loading = getDocument({
            data: new Uint8Array(file),
            isEvalSupported: false,
            useWorkerFetch: false,
            useSystemFonts: true,
            useWasm: false,
            CMapReaderFactory: CMapReader,
            StandardFontDataFactory: StandardFontReader,
        });
        try {
            const pdf = await loading.promise;
            const render = async (index: number): Promise<void> => {
                const page = await pdf.getPage(index + 1);
                const dimensions = page.getViewport({ scale: 1 });
                const width = Math.min(1400, viewport.clientWidth || 420);
                const scale = Math.min(width / dimensions.width, 2400 / dimensions.height) * Math.min(devicePixelRatio, 2);
                const screen = page.getViewport({ scale });
                const canvas = document.createElement('canvas');
                canvas.width = screen.width;
                canvas.height = screen.height;
                await page.render({ canvas, viewport: screen }).promise;
                viewport.replaceChildren(canvas);
                page.cleanup();
            };
            await render(0);
            addOfficePager(controls, pdf.numPages, render);
            return () => { void loading.destroy(); };
        } catch (error) {
            void loading.destroy();
            throw error;
        }
    },
});
