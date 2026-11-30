// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapPreviewVisualValidationResult } from '../common/qaap-visual-verification';
import { nls } from '@theia/core/lib/common/nls';

function hasAccessibleName(element: Element): boolean {
    return !!(
        element.getAttribute('aria-label')?.trim()
        || element.getAttribute('aria-labelledby')?.trim()
        || element.getAttribute('title')?.trim()
        || element.textContent?.trim()
    );
}

function inputHasLabel(input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, doc: Document): boolean {
    if (input.getAttribute('aria-label')?.trim() || input.getAttribute('aria-labelledby')?.trim()) {
        return true;
    }
    if (input.closest('label')) {
        return true;
    }
    const id = input.id.trim();
    return !!id && [...doc.querySelectorAll('label[for]')].some(label => label.getAttribute('for') === id);
}

const QAAP_PREVIEW_PROXY_FAILURES = new Set([
    'This preview belongs to another execution.',
    'This preview port belongs to another workspace.',
    'Cannot proxy the Qaap IDE port. Use a different dev-server port.',
]);

export interface QaapPreviewRuntimeDiagnostic {
    readonly kind?: string;
    readonly message?: string;
}

interface QaapPreviewDiagnosticsWindow extends Window {
    readonly __qaapPreviewDiagnostics?: {
        readonly errors?: readonly QaapPreviewRuntimeDiagnostic[];
    };
}

/** Runtime failures recorded by the early script injected into proxied preview HTML. */
export function qaapPreviewRuntimeDiagnostics(doc: Document): readonly QaapPreviewRuntimeDiagnostic[] {
    try {
        const win = doc.defaultView as QaapPreviewDiagnosticsWindow | null;
        return Array.isArray(win?.__qaapPreviewDiagnostics?.errors)
            ? win.__qaapPreviewDiagnostics.errors
            : [];
    } catch {
        return [];
    }
}

/** True when the iframe rendered Qaap's fail-closed proxy response instead of the project app. */
export function qaapPreviewDocumentIsProxyFailure(doc: Document): boolean {
    const bodyText = doc.body?.innerText?.trim() ?? doc.body?.textContent?.trim() ?? '';
    return QAAP_PREVIEW_PROXY_FAILURES.has(bodyText);
}

/** Box size of a rendered element, as read from layout. */
export interface QaapPreviewElementSize {
    readonly width: number;
    readonly height: number;
}

/** Reads the layout box of an element. Injectable so environments without layout (jsdom) can supply one. */
export type QaapPreviewElementSizeReader = (element: Element) => QaapPreviewElementSize;

/** Default reader: the element's rendered box from layout (zeros when nothing is laid out). */
export const readQaapPreviewRenderedSize: QaapPreviewElementSizeReader = (element: Element): QaapPreviewElementSize => {
    const rect = element.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
};

/**
 * Elements that count as real content on a page with little text. Keep this selector identical to
 * the one in PAGE_SMOKE_CHECK (packages/qaap-cloud-workspace/src/node/qaap-headless-visual-capture.ts),
 * which runs the same rule inside the headless page.
 */
const QAAP_PREVIEW_MEANINGFUL_ELEMENTS = 'h1, h2, h3, h4, h5, h6, img, svg, canvas, video, picture, button, input, textarea, select, iframe';

/**
 * True when the element or any ancestor up to and including <html> has computed opacity 0.
 * Opacity is not inherited, so the ancestor walk is needed; it stops at the first match.
 */
function qaapPreviewIsFullyTransparent(element: Element, view: Window | null): boolean {
    for (let current: Element | null = element; current; current = current.parentElement) {
        if (Number.parseFloat(view?.getComputedStyle(current).opacity ?? '') === 0) {
            return true;
        }
    }
    return false;
}

/**
 * True when at least one meaningful element is rendered: non-zero width and height, not
 * `display:none`, not `visibility:hidden` and not fully transparent (opacity 0 on itself or an
 * ancestor). Stops at the first rendered match.
 */
export function qaapPreviewHasRenderedMeaningfulElement(
    doc: Document,
    readSize: QaapPreviewElementSizeReader = readQaapPreviewRenderedSize,
): boolean {
    const view = doc.defaultView;
    for (const element of doc.querySelectorAll(QAAP_PREVIEW_MEANINGFUL_ELEMENTS)) {
        const style = view?.getComputedStyle(element);
        if (style?.display === 'none' || style?.visibility === 'hidden' || qaapPreviewIsFullyTransparent(element, view)) {
            continue;
        }
        const size = readSize(element);
        if (size.width > 0 && size.height > 0) {
            return true;
        }
    }
    return false;
}

/**
 * Fast same-origin DOM smoke check run immediately before screenshot capture. `readSize` only
 * matters for the empty-page rule: without layout every element reads as unrendered.
 */
export function validateQaapPreviewDocument(
    doc: Document,
    frame: Pick<HTMLIFrameElement, 'clientWidth'>,
    readSize: QaapPreviewElementSizeReader = readQaapPreviewRenderedSize,
): QaapPreviewVisualValidationResult {
    const issues: string[] = [];
    const fatalIssues: string[] = [];
    const bodyText = doc.body?.innerText?.trim() ?? doc.body?.textContent?.trim() ?? '';
    if (qaapPreviewDocumentIsProxyFailure(doc)) {
        fatalIssues.push(nls.localize(
            'qaap/visualVerification/proxyFailure',
            'Qaap rendered a preview proxy failure instead of the project application.',
        ));
    }
    if (bodyText.length < 20 && !qaapPreviewHasRenderedMeaningfulElement(doc, readSize)) {
        fatalIssues.push(nls.localize(
            'qaap/visualVerification/emptyPage',
            'The page appears empty or contains very little visible text.',
        ));
    }
    if (!doc.querySelector('h1')) {
        issues.push('No primary page heading (h1) was found.');
    }
    const brokenImages = [...doc.images].filter(image => image.complete && image.naturalWidth === 0);
    if (brokenImages.length > 0) {
        issues.push(`${brokenImages.length} image${brokenImages.length === 1 ? '' : 's'} failed to load.`);
    }
    const unnamedButtons = [...doc.querySelectorAll('button, [role="button"]')].filter(button => !hasAccessibleName(button));
    if (unnamedButtons.length > 0) {
        issues.push(`${unnamedButtons.length} button${unnamedButtons.length === 1 ? '' : 's'} lack an accessible name.`);
    }
    const unlabeledInputs = [...doc.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')]
        .filter(input => input.type !== 'hidden' && !inputHasLabel(input, doc));
    if (unlabeledInputs.length > 0) {
        issues.push(`${unlabeledInputs.length} form control${unlabeledInputs.length === 1 ? '' : 's'} lack a label.`);
    }
    const viewportWidth = frame.clientWidth || doc.documentElement.clientWidth;
    if (viewportWidth > 0 && doc.documentElement.scrollWidth > viewportWidth + 2) {
        issues.push('The page has horizontal overflow at the captured viewport width.');
    }
    for (const diagnostic of qaapPreviewRuntimeDiagnostics(doc)) {
        const kind = diagnostic.kind?.trim() || 'runtime';
        const message = diagnostic.message?.trim() || 'Unknown application error';
        fatalIssues.push(`${kind}: ${message}`);
    }
    const allIssues = [...fatalIssues, ...issues];
    const interactiveCount = doc.querySelectorAll('a, button, input, textarea, select, [role="button"]').length;
    return {
        status: fatalIssues.length > 0 ? 'failed' : issues.length > 0 ? 'warning' : 'passed',
        readiness: allIssues.length === 0 ? 'render_ready' : 'failed',
        summary: fatalIssues.length > 0
            ? nls.localize(
                'qaap/visualVerification/renderFailedFindings',
                'Preview render failed with {0} blocking finding(s).',
                fatalIssues.length,
            )
            : issues.length === 0
            ? `Preview loaded and passed the DOM smoke check (${interactiveCount} interactive elements).`
            : `Preview loaded with ${issues.length} visual/accessibility finding${issues.length === 1 ? '' : 's'}.`,
        issues: allIssues,
    };
}
