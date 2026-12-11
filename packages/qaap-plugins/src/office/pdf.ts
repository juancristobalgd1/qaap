// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type PDFPageProxy, type RenderTask, TextLayer } from 'pdfjs-dist';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import { bindOfficePageSelection } from './office-selection';
import { createPdfControls, stepPdfZoom } from './pdf-controls';
import { officeAgentNumbers, officeAgentRect, readOfficeUnits } from './office-agent';
import { findTextOffsets, highlightText, officeFindRect } from './office-text-search';
import { addOutlineEntry, markOfficeFit, MAX_FIND_RESULTS, OfficeFit, OfficeMatch, officeButton, officeLabels, pageScale, startOfficeViewer } from './viewer';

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

const PDF_ACTUAL_SCALE = 96 / 72;
const THUMB_WIDTH = 126;

interface PdfPageView {
    readonly number: number;
    readonly element: HTMLElement;
    readonly thumbnail: HTMLButtonElement;
    width: number;
    height: number;
    drawn?: Promise<TextLayer | undefined>;
    renderTask?: RenderTask;
    textLayer?: TextLayer;
    thumbnailTask?: RenderTask;
    thumbnailLoaded?: boolean;
    thumbnailGeneration: number;
    generation: number;
}

interface PdfBookmark {
    readonly title: string;
    readonly dest: string | unknown[] | null;
    readonly items: readonly PdfBookmark[];
}

/** Text item indices are preserved so results can be highlighted on the rendered page. */
function pdfText(content: TextContent): { text: string; starts: number[] } {
    let text = '';
    const starts: number[] = [];
    for (const item of content.items) {
        if ('str' in item) {
            starts.push(text.length);
            text += item.str;
            if (item.hasEOL && !text.endsWith(' ')) {
                text += ' ';
            }
        }
    }
    return { text, starts };
}

function pdfMatch(layer: TextLayer, starts: readonly number[], start: number, end: number): Range | undefined {
    const range = document.createRange();
    let began = false;
    for (const [index, span] of layer.textDivs.entries()) {
        const node = span.firstChild;
        if (!(node instanceof Text)) {
            continue;
        }
        const offset = starts[index];
        const nodeEnd = offset + node.length;
        if (!began && start < nodeEnd && end > offset) {
            range.setStart(node, Math.max(0, start - offset));
            began = true;
        }
        if (began && end <= nodeEnd) {
            range.setEnd(node, Math.max(0, end - offset));
            return range;
        }
    }
    return undefined;
}

startOfficeViewer({
    async open(file, viewport) {
        const loading = getDocument({
            data: new Uint8Array(file),
            isEvalSupported: false,
            useWorkerFetch: false,
            useSystemFonts: true,
            useWasm: false,
            CMapReaderFactory: CMapReader,
            StandardFontDataFactory: StandardFontReader,
        });
        let pdf: PDFDocumentProxy;
        let first: PDFPageProxy;
        try {
            pdf = await loading.promise;
            first = await pdf.getPage(1);
        } catch (error) {
            void loading.destroy();
            throw error;
        }

        const scroller = viewport.parentElement!;
        const documentView = document.createElement('div');
        documentView.className = 'office-pdf-pages';
        viewport.append(documentView);
        const navigation = document.createElement('div');
        navigation.className = 'office-navigation-panel office-pdf-navigation';
        const navigationTabs = document.createElement('div');
        const thumbnails = document.createElement('div');
        thumbnails.className = 'office-pdf-thumbnails';
        const outline = document.createElement('div');
        outline.hidden = true;
        const labels = officeLabels();
        const showNavigation = (pagesVisible: boolean): void => {
            thumbnails.hidden = !pagesVisible;
            outline.hidden = pagesVisible;
            pagesButton.setAttribute('aria-pressed', String(pagesVisible));
            outlineButton.setAttribute('aria-pressed', String(!pagesVisible));
        };
        const pagesButton = officeButton(labels.pages ?? '', () => showNavigation(true));
        const outlineButton = officeButton(labels.outline ?? '', () => showNavigation(false));
        navigationTabs.append(pagesButton, outlineButton);
        navigation.append(navigationTabs, thumbnails, outline);
        showNavigation(true);

        let mode: OfficeFit | number = 'width';
        let disposed = false;
        let current: PdfPageView | undefined;
        let matchPage: PdfPageView | undefined;
        const firstSize = first.getViewport({ scale: PDF_ACTUAL_SCALE });
        const pages: PdfPageView[] = [];
        const byElement = new Map<Element, PdfPageView>();
        const scaleFor = (page: PdfPageView): number =>
            typeof mode === 'number' ? mode : pageScale(scroller, page.width, page.height, mode);
        const footer = createPdfControls(
            pdf.numPages,
            number => {
                const page = pages[number - 1];
                if (page) {
                    goTo(page);
                }
            },
            direction => applyZoom(stepPdfZoom(scaleFor(current ?? pages[0]), direction)),
            // Fit toggles between fit-width and fit-page, as the bottom bar's Fit label promises.
            () => applyZoom(mode === 'width' ? 'page' : 'width'),
        );
        const footerHeight = (): number => footer.element.offsetHeight + 20;
        const resizeTail = (): void => {
            const last = pages[pages.length - 1];
            if (last) {
                // A short final page can still be brought to the top by the page controls.
                documentView.style.paddingBottom = `${Math.max(footerHeight(), scroller.clientHeight - last.element.offsetHeight)}px`;
            }
        };

        const resizePage = (page: PdfPageView): void => {
            if (!scroller.clientWidth || !scroller.clientHeight) {
                return;
            }
            const scale = scaleFor(page);
            page.element.style.width = `${page.width * scale}px`;
            page.element.style.height = `${page.height * scale}px`;
            page.element.style.setProperty('--total-scale-factor', String(PDF_ACTUAL_SCALE * scale
                * (page.element.dataset.userUnit ? Number(page.element.dataset.userUnit) : 1)));
        };
        const refreshZoom = (): void => {
            if (current && scroller.clientWidth) {
                footer.setZoom(scaleFor(current), mode === 'width');
            }
        };
        const resizeAll = (): void => {
            for (const page of pages) {
                resizePage(page);
            }
            resizeTail();
            refreshZoom();
        };
        const applyZoom = (next: OfficeFit | number): void => {
            const page = current;
            const relativeTop = page && page.element.offsetHeight
                ? Math.max(0, (scroller.scrollTop - page.element.offsetTop) / page.element.offsetHeight)
                : 0;
            mode = next;
            markOfficeFit(typeof mode === 'number' ? undefined : mode);
            resizeAll();
            if (page) {
                scroller.scrollTop = page.element.offsetTop + relativeTop * page.element.offsetHeight;
            }
        };
        const setCurrent = (page: PdfPageView): void => {
            if (current !== page) {
                current?.thumbnail.removeAttribute('aria-current');
                current = page;
                page.thumbnail.setAttribute('aria-current', 'page');
                footer.setPage(page.number);
                refreshZoom();
            }
        };
        const onScroll = (): void => {
            const position = scroller.scrollTop + 18;
            let low = 0;
            let high = pages.length - 1;
            while (low < high) {
                const mid = Math.ceil((low + high) / 2);
                if (pages[mid].element.offsetTop <= position) {
                    low = mid;
                } else {
                    high = mid - 1;
                }
            }
            setCurrent(pages[low]);
        };
        const goTo = (page: PdfPageView): void => {
            scroller.scrollTop = page.element.offsetTop;
            setCurrent(page);
        };
        const updateDimensions = (view: PdfPageView, page: PDFPageProxy): void => {
            const size = page.getViewport({ scale: PDF_ACTUAL_SCALE });
            view.width = size.width;
            view.height = size.height;
            view.element.dataset.userUnit = String(page.userUnit);
            resizePage(view);
            if (view.number === pdf.numPages) {
                resizeTail();
            }
            if (view === current) {
                refreshZoom();
            }
        };
        const dropCanvas = (page: PdfPageView): void => {
            page.generation++;
            page.renderTask?.cancel();
            page.textLayer?.cancel();
            page.renderTask = page.textLayer = page.drawn = undefined;
            page.element.replaceChildren();
        };
        const draw = (view: PdfPageView): Promise<TextLayer | undefined> => {
            if (view.drawn) {
                return view.drawn;
            }
            const generation = view.generation;
            view.drawn = (async () => {
                const page = await pdf.getPage(view.number);
                if (disposed || generation !== view.generation) {
                    return undefined;
                }
                updateDimensions(view, page);
                const canvas = document.createElement('canvas');
                const layer = document.createElement('div');
                layer.className = 'office-pdf-text';
                const scale = Math.min(2.6, 1850 / view.width, 2400 / view.height);
                const screen = page.getViewport({ scale: scale * PDF_ACTUAL_SCALE });
                canvas.width = Math.ceil(screen.width);
                canvas.height = Math.ceil(screen.height);
                view.element.replaceChildren(canvas, layer);
                view.renderTask = page.render({ canvas, viewport: screen });
                const textLayer = new TextLayer({
                    textContentSource: page.streamTextContent(),
                    container: layer,
                    viewport: page.getViewport({ scale: PDF_ACTUAL_SCALE }),
                });
                view.textLayer = textLayer;
                await Promise.all([view.renderTask.promise, textLayer.render()]);
                return textLayer;
            })().catch(() => {
                if (!disposed && generation === view.generation) {
                    dropCanvas(view);
                    const message = document.createElement('p');
                    message.textContent = document.getElementById('office-error')?.dataset.open ?? '';
                    view.element.append(message);
                }
                return undefined;
            });
            return view.drawn;
        };
        const drawThumbnail = async (view: PdfPageView): Promise<void> => {
            if (view.thumbnailLoaded) {
                return;
            }
            view.thumbnailLoaded = true;
            const generation = ++view.thumbnailGeneration;
            const page = await pdf.getPage(view.number);
            if (disposed || generation !== view.thumbnailGeneration) {
                return;
            }
            const size = page.getViewport({ scale: 1 });
            const thumbnailSize = page.getViewport({ scale: Math.min(THUMB_WIDTH / size.width, 180 / size.height) });
            const canvas = view.thumbnail.querySelector('canvas')!;
            canvas.width = Math.ceil(thumbnailSize.width);
            canvas.height = Math.ceil(thumbnailSize.height);
            canvas.style.removeProperty('width');
            canvas.style.removeProperty('aspect-ratio');
            view.thumbnailTask = page.render({ canvas, viewport: thumbnailSize });
            try {
                await view.thumbnailTask.promise;
            } catch (error) {
                if (!disposed && generation === view.thumbnailGeneration) {
                    throw error;
                }
            }
        };

        const viewportObserver = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const page = byElement.get(entry.target)!;
                if (entry.isIntersecting) {
                    void draw(page);
                } else if (page !== matchPage && page.drawn) {
                    dropCanvas(page);
                }
            }
        }, { root: scroller, rootMargin: '350px 0px' });
        const thumbnailObserver = new IntersectionObserver(entries => {
            for (const entry of entries) {
                const page = byElement.get(entry.target)!;
                if (entry.isIntersecting) {
                    void drawThumbnail(page).catch(() => { page.thumbnailLoaded = false; });
                } else if (page.thumbnailLoaded) {
                    page.thumbnailGeneration++;
                    page.thumbnailLoaded = false;
                    page.thumbnailTask?.cancel();
                    page.thumbnailTask = undefined;
                    const canvas = page.thumbnail.querySelector('canvas')!;
                    canvas.style.aspectRatio = `${canvas.width} / ${canvas.height}`;
                    canvas.style.width = `${canvas.width}px`;
                    canvas.width = canvas.height = 0;
                }
            }
        }, { root: document.getElementById('office-navigation'), rootMargin: '100px 0px' });

        for (let number = 1; number <= pdf.numPages; number++) {
            const element = document.createElement('section');
            element.className = 'office-pdf-page';
            element.setAttribute('aria-label', `${labels.page ?? ''} ${number}`);
            element.tabIndex = 0;
            const thumbnail = officeButton('', () => goTo(view));
            thumbnail.setAttribute('aria-label', `${labels.page ?? ''} ${number}`);
            const canvas = document.createElement('canvas');
            canvas.width = THUMB_WIDTH;
            canvas.height = Math.min(180, Math.round(THUMB_WIDTH * firstSize.height / firstSize.width));
            canvas.setAttribute('aria-hidden', 'true');
            thumbnail.append(canvas, String(number));
            const view: PdfPageView = {
                number, element, thumbnail, width: firstSize.width, height: firstSize.height, generation: 0, thumbnailGeneration: 0,
            };
            pages.push(view);
            byElement.set(element, view);
            byElement.set(thumbnail, view);
            documentView.append(element);
            thumbnails.append(thumbnail);
            viewportObserver.observe(element);
            thumbnailObserver.observe(thumbnail);
        }
        setCurrent(pages[0]);
        scroller.addEventListener('scroll', onScroll, { passive: true });
        const resize = new ResizeObserver(resizeAll);
        resize.observe(scroller);

        const openBookmark = async (destination: NonNullable<PdfBookmark['dest']>): Promise<void> => {
            const dest = typeof destination === 'string' ? await pdf.getDestination(destination) : destination;
            const ref = dest?.[0];
            const index = typeof ref === 'number' ? ref
                : ref && typeof ref === 'object' && 'num' in ref && 'gen' in ref
                    ? await pdf.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0]) : -1;
            const target = pages[index];
            if (target && !disposed) {
                goTo(target);
                const kind = dest?.[1]?.name;
                const y = kind === 'XYZ' ? dest?.[3] : kind === 'FitH' || kind === 'FitBH' ? dest?.[2] : undefined;
                if (typeof y === 'number') {
                    const page = await pdf.getPage(index + 1);
                    const size = page.getViewport({ scale: target.element.clientWidth / target.width * PDF_ACTUAL_SCALE });
                    if (!disposed) {
                        scroller.scrollTop = target.element.offsetTop + size.convertToViewportPoint(0, y)[1];
                    }
                }
            }
        };
        const addBookmarks = (bookmarks: readonly PdfBookmark[], depth: number): void => {
            for (const bookmark of bookmarks) {
                const destination = bookmark.dest;
                if (destination) {
                    addOutlineEntry(outline, bookmark.title, depth, () => { void openBookmark(destination).catch(() => undefined); });
                }
                addBookmarks(bookmark.items, depth + 1);
            }
        };
        void pdf.getOutline().then(bookmarks => {
            if (disposed) {
                return;
            }
            addBookmarks(bookmarks ?? [], 0);
            if (!outline.childElementCount) {
                const empty = document.createElement('p');
                empty.textContent = labels.noOutline ?? '';
                outline.append(empty);
            }
        }).catch(() => undefined);

        const disposeSelection = bindOfficePageSelection(viewport, documentView, labels.page ?? '', target => {
            const page = target.closest<HTMLElement>('.office-pdf-page');
            const view = page ? byElement.get(page) : undefined;
            return view && {
                element: view.element,
                number: view.number,
                text: async () => {
                    const source = await pdf.getPage(view.number);
                    return pdfText(await source.getTextContent()).text.trim();
                },
            };
        });
        const clearMatch = (): void => {
            highlightText(undefined);
            matchPage = undefined;
        };
        return {
            navigation,
            floatingControls: footer.element,
            agent: {
                location: () => current && { page: current.number, label: `page ${current.number} of ${pdf.numPages}` },
                counts: () => ({ pages: pdf.numPages }),
                read: async range => {
                    if (range && range.kind !== 'pages') {
                        throw new Error('A PDF is read by page: use "page 3" or "pages 2-4".');
                    }
                    const from = range?.kind === 'pages' ? range.from : (current?.number ?? 1);
                    const to = range?.kind === 'pages' ? range.to : from;
                    return readOfficeUnits('Page', officeAgentNumbers(from, to, pdf.numPages, 'page'), async number => {
                        const page = await pdf.getPage(number);
                        return pdfText(await page.getTextContent()).text;
                    });
                },
                goto: async target => {
                    if (target.page === undefined) {
                        throw new Error('A PDF moves by page: use "page N".');
                    }
                    const view = pages[target.page - 1];
                    if (!view) {
                        throw new Error(`There is no page ${target.page} (the document has ${pages.length}).`);
                    }
                    goTo(view);
                    return officeAgentRect(view.element);
                },
                viewRect: () => current && officeAgentRect(current.element),
                matchRect: () => officeFindRect(),
            },
            setFit: applyZoom,
            pageBy(delta) {
                const index = Math.min(pages.length - 1, Math.max(0, (current?.number ?? 1) - 1 + delta));
                goTo(pages[index]);
            },
            zoomBy(direction) {
                applyZoom(stepPdfZoom(scaleFor(current ?? pages[0]), direction));
            },
            async find(query, signal) {
                const results: OfficeMatch[] = [];
                for (const view of pages) {
                    if (signal.aborted || results.length >= MAX_FIND_RESULTS) {
                        break;
                    }
                    const page = await pdf.getPage(view.number);
                    const { text, starts } = pdfText(await page.getTextContent());
                    for (const [start, end] of findTextOffsets(text, query)) {
                        results.push(async revealSignal => {
                            matchPage = view;
                            goTo(view);
                            const layer = await draw(view);
                            if (layer && !disposed && !revealSignal.aborted) {
                                highlightText(pdfMatch(layer, starts, start, end));
                            }
                        });
                        if (results.length >= MAX_FIND_RESULTS) {
                            break;
                        }
                    }
                }
                return results;
            },
            clearMatch,
            dispose: () => {
                disposed = true;
                disposeSelection();
                resize.disconnect();
                viewportObserver.disconnect();
                thumbnailObserver.disconnect();
                scroller.removeEventListener('scroll', onScroll);
                for (const page of pages) {
                    dropCanvas(page);
                    page.thumbnailTask?.cancel();
                }
                void loading.destroy();
            },
        };
    },
});
