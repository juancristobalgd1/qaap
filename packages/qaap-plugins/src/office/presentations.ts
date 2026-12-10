// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { PptxViewer, RECOMMENDED_ZIP_LIMITS } from '@aiden0z/pptx-renderer';
import { addOfficePager, startOfficeViewer } from './viewer';

startOfficeViewer({
    async open(file, viewport, controls) {
        const viewer = new PptxViewer(viewport, { fitMode: 'contain', zipLimits: RECOMMENDED_ZIP_LIMITS, pdfjs: false });
        try {
            await viewer.open(file, { renderMode: 'slide', lazyMedia: true, lazySlides: true });
            if (!viewer.slideCount) {
                throw new Error('No slides found');
            }
            addOfficePager(controls, viewer.slideCount, index => viewer.goToSlide(index));
            return { dispose: () => viewer.destroy() };
        } catch (error) {
            viewer.destroy();
            throw error;
        }
    },
});
