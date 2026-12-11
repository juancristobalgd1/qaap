// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { PptxViewer, RECOMMENDED_ZIP_LIMITS } from '@aiden0z/pptx-renderer';
import { createPdfControls } from './pdf-controls';
import { bindOfficePageSelection } from './office-selection';
import { officeLabels, startOfficeViewer } from './viewer';

startOfficeViewer({
    async open(file, viewport) {
        const surface = document.createElement('div');
        surface.className = 'office-presentation';
        viewport.append(surface);
        const unit = officeLabels().slide ?? '';
        const viewer = new PptxViewer(surface, { fitMode: 'contain', zipLimits: RECOMMENDED_ZIP_LIMITS, pdfjs: false });
        viewer.on('sliderendered', ({ detail }) => {
            const slide = detail.element.parentElement;
            if (slide) {
                slide.tabIndex = 0;
                slide.setAttribute('aria-label', `${unit} ${detail.index + 1}`);
            }
        });
        try {
            await viewer.open(file, { renderMode: 'slide', lazyMedia: true, lazySlides: true });
            if (!viewer.slideCount) {
                throw new Error('No slides found');
            }
            const bar = createPdfControls(viewer.slideCount, number => {
                void Promise.resolve(viewer.goToSlide(number - 1)).then(() => bar.setPage(viewer.currentSlideIndex + 1));
            }, () => undefined, () => undefined, false);
            bar.setPage(viewer.currentSlideIndex + 1);
            const disposeSelection = bindOfficePageSelection(viewport, surface, unit, target => {
                const slide = surface.firstElementChild;
                return slide instanceof HTMLElement && slide.contains(target)
                    ? { element: slide, number: viewer.currentSlideIndex + 1, text: () => slide.innerText }
                    : undefined;
            });
            return {
                floatingControls: bar.element,
                pageBy(delta) {
                    const index = Math.min(viewer.slideCount - 1, Math.max(0, viewer.currentSlideIndex + delta));
                    void Promise.resolve(viewer.goToSlide(index)).then(() => bar.setPage(viewer.currentSlideIndex + 1));
                },
                dispose: () => {
                    disposeSelection();
                    viewer.destroy();
                },
            };
        } catch (error) {
            viewer.destroy();
            throw error;
        }
    },
});
