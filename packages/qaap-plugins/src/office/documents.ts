// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { renderAsync } from 'docx-preview';
import { startOfficeViewer } from './viewer';

startOfficeViewer({
    async open(file, viewport) {
        const documentView = document.createElement('div');
        documentView.className = 'office-document';
        viewport.append(documentView);
        await renderAsync(file, documentView, undefined, { renderAltChunks: false });
        const pageWidth = documentView.querySelector<HTMLElement>('section.docx')?.offsetWidth;
        const resize = new ResizeObserver(() => {
            if (pageWidth) {
                documentView.style.zoom = String(Math.min(1, viewport.clientWidth / (pageWidth + 32)));
            }
        });
        resize.observe(viewport);
        return () => {
            resize.disconnect();
            documentView.replaceChildren();
        };
    },
});
