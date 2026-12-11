// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { officeButton, officeLabels } from './viewer';

export const MIN_PDF_ZOOM = 0.25;
export const MAX_PDF_ZOOM = 4;
const ZOOM_STEPS = [MIN_PDF_ZOOM, 0.33, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2, 2.5, 3, MAX_PDF_ZOOM];

export function stepPdfZoom(scale: number, direction: -1 | 1): number {
    return direction > 0
        ? ZOOM_STEPS.find(step => step > scale + 0.001) ?? MAX_PDF_ZOOM
        : ZOOM_STEPS.findLast(step => step < scale - 0.001) ?? MIN_PDF_ZOOM;
}

/** The floating page bar. Presentations pass `withZoom` as false because slides always fit their frame. */
export function createPdfControls(
    count: number,
    goTo: (page: number) => void,
    stepZoom: (direction: -1 | 1) => void,
    fitWidth: () => void,
    withZoom = true,
): { element: HTMLElement; setPage(page: number): void; setZoom(scale: number, fit: boolean): void } {
    const labels = officeLabels();
    const element = document.createElement('div');
    element.className = 'office-pdf-controls office-floating-bar';
    element.setAttribute('role', 'group');
    element.setAttribute('aria-label', labels.pdfControls ?? '');
    let current = 1;
    const iconButton = (symbol: string, label: string | undefined, action: () => void): HTMLButtonElement => {
        const button = officeButton(symbol, action);
        button.title = label ?? '';
        button.setAttribute('aria-label', label ?? '');
        return button;
    };
    const previous = iconButton('↑', labels.previousPage, () => goTo(current - 1));
    const next = iconButton('↓', labels.nextPage, () => goTo(current + 1));
    const pageNumber = document.createElement('input');
    pageNumber.type = 'text';
    pageNumber.inputMode = 'numeric';
    pageNumber.autocomplete = 'off';
    pageNumber.maxLength = String(count).length + 1;
    pageNumber.style.setProperty('--office-page-digits', String(Math.max(2, String(count).length)));
    pageNumber.setAttribute('aria-label', labels.pageNumber ?? '');
    const total = document.createElement('span');
    total.className = 'office-pdf-page-total';
    total.textContent = labels.pageTotal?.replace('{0}', String(count)) ?? String(count);
    const zoomOut = iconButton('−', labels.zoomOut, () => stepZoom(-1));
    const fit = iconButton('', labels.fitWidth, fitWidth);
    const zoomIn = iconButton('+', labels.zoomIn, () => stepZoom(1));
    const zoomGroup = document.createElement('span');
    zoomGroup.className = 'office-pdf-zoom';
    zoomGroup.append(zoomOut, fit, zoomIn);
    element.append(previous, pageNumber, total, next);
    if (withZoom) {
        element.append(zoomGroup);
    }
    const restoreNumber = (): void => {
        pageNumber.value = String(current);
        pageNumber.removeAttribute('aria-invalid');
    };
    pageNumber.addEventListener('focus', () => pageNumber.select());
    pageNumber.addEventListener('blur', restoreNumber);
    pageNumber.addEventListener('input', () => pageNumber.removeAttribute('aria-invalid'));
    pageNumber.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            const typed = pageNumber.value.trim();
            const page = Number(typed);
            if (/^\d+$/.test(typed) && page >= 1 && page <= count) {
                goTo(page);
                pageNumber.blur();
            } else {
                pageNumber.setAttribute('aria-invalid', 'true');
            }
        } else if (event.key === 'Escape') {
            event.stopPropagation();
            pageNumber.blur();
        }
    });
    return {
        element,
        setPage(page) {
            current = page;
            if (document.activeElement !== pageNumber) {
                restoreNumber();
            }
            previous.disabled = page <= 1;
            next.disabled = page >= count;
        },
        setZoom(scale, fitted) {
            fit.textContent = fitted ? labels.fit ?? '' : `${Math.round(scale * 100)}%`;
            fit.setAttribute('aria-pressed', String(fitted));
            zoomOut.disabled = scale <= MIN_PDF_ZOOM;
            zoomIn.disabled = scale >= MAX_PDF_ZOOM;
        },
    };
}
