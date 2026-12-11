// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import {
    buildPresentation, materializeSlideNodes, parseZipLazyMedia, type PresentationData, RECOMMENDED_ZIP_LIMITS, renderSlide,
    searchPresentation, type SlideHandle, type SlideRendererOptions,
} from '@aiden0z/pptx-renderer';
import { slideTextRanges } from './office-slide-find';
import { activeSlideIndex, clampSlideIndex, fitPageScale, fitWidthScale, SLIDE_GAP, slideTitle, THUMBNAIL_WIDTH } from './office-slide-model';
import { bindOfficePageSelection } from './office-selection';
import { officeAgentNumbers, officeAgentRect, readOfficeUnits } from './office-agent';
import { highlightText, officeFindRect } from './office-text-search';
import { createPdfControls, MAX_PDF_ZOOM, MIN_PDF_ZOOM, stepPdfZoom } from './pdf-controls';
import { MAX_FIND_RESULTS, officeButton, officeLabels, OfficeDocument, OfficeFit, OfficeMatch, startOfficeViewer } from './viewer';

/** Frames are rendered this far outside the visible area, so scrolling rarely reveals an empty slide. */
const FRAME_RENDER_MARGIN = '800px 0px';
const THUMBNAIL_RENDER_MARGIN = '200px 0px';
/** The active slide is the one under this share of the viewer height, measured from the top. */
const READING_LINE = 0.3;

interface SlideView {
    readonly index: number;
    readonly frame: HTMLElement;
    readonly host: HTMLElement;
    readonly thumbnail: HTMLButtonElement;
    readonly thumbnailHost: HTMLElement;
    readonly outline: HTMLButtonElement;
    rendered: boolean;
    thumbnailRendered: boolean;
}

type ChartSet = NonNullable<SlideRendererOptions['chartInstances']>;

function setCurrent(element: HTMLElement, current: boolean): void {
    if (current) {
        element.setAttribute('aria-current', 'true');
    } else {
        element.removeAttribute('aria-current');
    }
}

/** A box with the slide's intrinsic size; the renderer's slide element is placed inside it and scaled from its corner. */
function slideHost(width: number, height: number): HTMLElement {
    const host = document.createElement('div');
    host.className = 'office-slide-host';
    host.style.width = `${width}px`;
    host.style.height = `${height}px`;
    return host;
}

startOfficeViewer({
    async open(file, viewport) {
        const labels = officeLabels();
        const unit = labels.slide ?? '';
        // The scroller is the shared content element, which also hosts the floating bar.
        const scroller = viewport.parentElement!;
        const surface = document.createElement('div');
        surface.className = 'office-presentation';
        viewport.append(surface);

        const mediaUrlCache = new Map<string, string>();
        const chartInstances: ChartSet = new Set();
        const handles: SlideHandle[] = [];
        const cleanups: Array<() => void> = [];
        const cleanAll = (): void => {
            cleanups.splice(0).forEach(cleanup => cleanup());
        };
        try {
            // Lazy ZIP parsing keeps media out of memory until a slide draws it; lazy slides parse their nodes on first use.
            const files = await parseZipLazyMedia(file, RECOMMENDED_ZIP_LIMITS);
            const presentation: PresentationData = buildPresentation(files, { lazySlides: true });
            const count = presentation.slides.length;
            if (!count) {
                throw new Error('No slides found');
            }
            const slideWidth = presentation.width;
            const slideHeight = presentation.height;
            const options: SlideRendererOptions = { mediaUrlCache, chartInstances };

            const navigation = document.createElement('div');
            navigation.className = 'office-navigation-panel office-slide-navigation';
            const tabs = document.createElement('div');
            tabs.className = 'office-slide-tabs';
            tabs.setAttribute('role', 'tablist');
            const thumbnails = document.createElement('div');
            thumbnails.className = 'office-slide-thumbnails';
            thumbnails.setAttribute('role', 'tabpanel');
            const outline = document.createElement('div');
            outline.className = 'office-slide-outline';
            outline.setAttribute('role', 'tabpanel');
            outline.hidden = true;
            const showPanel = (slides: boolean): void => {
                thumbnails.hidden = !slides;
                outline.hidden = slides;
                slidesTab.setAttribute('aria-selected', String(slides));
                outlineTab.setAttribute('aria-selected', String(!slides));
            };
            const slidesTab = officeButton(labels.slides ?? '', () => showPanel(true));
            const outlineTab = officeButton(labels.outline ?? '', () => showPanel(false));
            slidesTab.setAttribute('role', 'tab');
            outlineTab.setAttribute('role', 'tab');
            tabs.append(slidesTab, outlineTab);
            navigation.append(tabs, thumbnails, outline);
            showPanel(true);

            const views: SlideView[] = [];
            for (let index = 0; index < count; index++) {
                const frame = document.createElement('div');
                frame.className = 'office-slide-frame';
                frame.tabIndex = 0;
                frame.dataset.index = String(index);
                frame.setAttribute('aria-label', `${unit} ${index + 1}`);
                const host = slideHost(slideWidth, slideHeight);
                frame.append(host);

                const thumbnailHost = slideHost(slideWidth, slideHeight);
                const thumbnailSlide = document.createElement('span');
                thumbnailSlide.className = 'office-slide-thumb';
                thumbnailSlide.append(thumbnailHost);
                const thumbnailNumber = document.createElement('span');
                thumbnailNumber.className = 'office-slide-number';
                thumbnailNumber.textContent = String(index + 1);
                const thumbnail = officeButton('', () => goTo(index));
                thumbnail.className = 'office-slide-thumbnail';
                thumbnail.setAttribute('aria-label', `${unit} ${index + 1}`);
                thumbnail.replaceChildren(thumbnailSlide, thumbnailNumber);

                // Outline titles come from the title placeholder, so each slide's nodes are parsed once while the file opens.
                materializeSlideNodes(presentation, presentation.slides[index]);
                const title = slideTitle(presentation.slides[index].nodes) || `${unit} ${index + 1}`;
                const outlineTitle = document.createElement('span');
                outlineTitle.className = 'office-slide-outline-title';
                outlineTitle.textContent = title;
                outlineTitle.title = title;
                const outlineNumber = document.createElement('span');
                outlineNumber.className = 'office-slide-outline-number';
                outlineNumber.textContent = String(index + 1);
                const entry = officeButton('', () => goTo(index));
                entry.className = 'office-slide-outline-entry';
                entry.replaceChildren(outlineTitle, outlineNumber);

                thumbnails.append(thumbnail);
                outline.append(entry);
                surface.append(frame);
                views.push({ index, frame, host, thumbnail, thumbnailHost, outline: entry, rendered: false, thumbnailRendered: false });
            }

            let scale = 1;
            let fit: OfficeFit | undefined = 'width';
            let active = -1;
            // Document-space tops of the frames; valid until the scale or the viewer width changes.
            let tops: number[] = [];
            let frameRequest: number | undefined;

            const renderInto = (host: HTMLElement, index: number): void => {
                try {
                    const handle = renderSlide(presentation, presentation.slides[index], options);
                    handles.push(handle);
                    host.append(handle.element);
                } catch {
                    host.classList.add('office-slide-failed');
                }
            };
            const renderFrame = (view: SlideView): void => {
                if (!view.rendered) {
                    view.rendered = true;
                    renderInto(view.host, view.index);
                }
            };
            const renderThumbnail = (view: SlideView): void => {
                if (!view.thumbnailRendered) {
                    view.thumbnailRendered = true;
                    renderInto(view.thumbnailHost, view.index);
                }
            };

            const layout = (): void => {
                tops = views.map(view => view.frame.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop);
            };
            const apply = (): void => {
                surface.style.setProperty('--office-slide-ratio', `${slideWidth} / ${slideHeight}`);
                for (const view of views) {
                    view.frame.style.width = `${slideWidth * scale}px`;
                    view.host.style.transform = `scale(${scale})`;
                }
                layout();
                bar.setZoom(scale, fit !== undefined);
            };
            const zoomTo = (next: number, mode: OfficeFit | undefined): void => {
                fit = mode;
                scale = Math.min(MAX_PDF_ZOOM, Math.max(MIN_PDF_ZOOM, next));
                apply();
            };
            const applyFit = (mode: OfficeFit): void => {
                fit = mode;
                if (mode === 'actual') {
                    scale = 1;
                } else if (mode === 'page') {
                    // Fit page never makes the slide wider than the viewer allows.
                    scale = Math.min(fitPageScale(scroller.clientHeight, slideHeight), fitWidthScale(scroller.clientWidth, slideWidth));
                } else {
                    scale = fitWidthScale(scroller.clientWidth, slideWidth);
                }
                scale = Math.min(MAX_PDF_ZOOM, Math.max(MIN_PDF_ZOOM, scale));
                apply();
            };

            const setActive = (index: number): void => {
                if (index === active) {
                    return;
                }
                if (active >= 0) {
                    setCurrent(views[active].thumbnail, false);
                    setCurrent(views[active].outline, false);
                }
                active = index;
                setCurrent(views[index].thumbnail, true);
                setCurrent(views[index].outline, true);
                bar.setPage(index + 1);
                if (!thumbnails.hidden) {
                    views[index].thumbnail.scrollIntoView({ block: 'nearest' });
                }
            };
            const goTo = (index: number): void => {
                const target = clampSlideIndex(index, count);
                setActive(target);
                scroller.scrollTo({ top: Math.max(0, tops[target] - SLIDE_GAP), behavior: 'smooth' });
            };

            const bar = createPdfControls(count, number => { goTo(number - 1); }, direction => {
                zoomTo(stepPdfZoom(scale, direction), undefined);
            }, () => { applyFit('width'); }, true);
            bar.setPage(1);

            const onScroll = (): void => {
                if (frameRequest !== undefined) {
                    return;
                }
                frameRequest = requestAnimationFrame(() => {
                    frameRequest = undefined;
                    const atEnd = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
                    setActive(activeSlideIndex(tops, scroller.scrollTop + scroller.clientHeight * READING_LINE, atEnd));
                });
            };
            scroller.addEventListener('scroll', onScroll, { passive: true });
            cleanups.push(() => {
                scroller.removeEventListener('scroll', onScroll);
                if (frameRequest !== undefined) {
                    cancelAnimationFrame(frameRequest);
                }
            });

            const frameObserver = new IntersectionObserver(entries => {
                for (const entry of entries) {
                    if (entry.isIntersecting) {
                        renderFrame(views[Number((entry.target as HTMLElement).dataset.index)]);
                    }
                }
            }, { root: scroller, rootMargin: FRAME_RENDER_MARGIN });
            const thumbnailObserver = new IntersectionObserver(entries => {
                for (const entry of entries) {
                    if (entry.isIntersecting) {
                        renderThumbnail(views[Number((entry.target as HTMLElement).dataset.index)]);
                    }
                }
            }, { root: document.getElementById('office-navigation'), rootMargin: THUMBNAIL_RENDER_MARGIN });
            for (const view of views) {
                frameObserver.observe(view.frame);
                view.thumbnail.dataset.index = String(view.index);
                thumbnailObserver.observe(view.thumbnail);
                view.thumbnailHost.style.transform = `scale(${THUMBNAIL_WIDTH / slideWidth})`;
            }
            cleanups.push(() => {
                frameObserver.disconnect();
                thumbnailObserver.disconnect();
            });

            const resize = new ResizeObserver(() => {
                apply();
                if (fit) {
                    applyFit(fit);
                }
            });
            resize.observe(scroller);
            cleanups.push(() => resize.disconnect());

            applyFit('width');
            setActive(0);

            cleanups.push(bindOfficePageSelection(viewport, surface, unit, target => {
                const frame = target.closest<HTMLElement>('.office-slide-frame');
                if (!frame || !surface.contains(frame)) {
                    return undefined;
                }
                const index = Number(frame.dataset.index);
                const host = views[index].host;
                return { element: frame, number: index + 1, text: () => host.innerText };
            }));

            const find = async (query: string, signal: AbortSignal): Promise<OfficeMatch[]> => {
                // The renderer's text index names the slides that contain the query; only those are rendered and searched.
                let candidates: number[];
                try {
                    candidates = [...new Set(searchPresentation(presentation, query).map(result => result.slideIndex))].sort((a, b) => a - b);
                } catch {
                    candidates = views.map(view => view.index);
                }
                const matches: OfficeMatch[] = [];
                for (const index of candidates) {
                    if (signal.aborted || matches.length >= MAX_FIND_RESULTS) {
                        break;
                    }
                    const view = views[index];
                    renderFrame(view);
                    // Yield between slides so the search field stays responsive on large decks.
                    await new Promise<void>(resolve => { setTimeout(resolve, 0); });
                    for (const range of slideTextRanges(view.host, query, MAX_FIND_RESULTS - matches.length)) {
                        matches.push(() => {
                            scroller.scrollTop = Math.max(0, tops[index] - SLIDE_GAP);
                            highlightText(range);
                        });
                    }
                }
                return matches;
            };

            const presentationView: OfficeDocument = {
                floatingControls: bar.element,
                agent: {
                    location: () => (active >= 0 ? { slide: active + 1, label: `slide ${active + 1} of ${count}` } : undefined),
                    counts: () => ({ slides: count }),
                    read: async range => {
                        if (range && range.kind !== 'slide') {
                            throw new Error('A presentation is read by slide: use "slide 3".');
                        }
                        const number = range?.kind === 'slide' ? range.slide : active + 1;
                        return readOfficeUnits('Slide', officeAgentNumbers(number, number, count, 'slide'), async slide => {
                            const view = views[slide - 1];
                            renderFrame(view);
                            return view.host.innerText;
                        });
                    },
                    goto: async target => {
                        if (target.slide === undefined) {
                            throw new Error('A presentation moves by slide: use "slide N".');
                        }
                        if (target.slide > count) {
                            throw new Error(`There is no slide ${target.slide} in this deck (it has ${count}).`);
                        }
                        const index = target.slide - 1;
                        goTo(index);
                        // The smooth scroll of goTo would leave the cursor aimed at the old position: land there at once.
                        scroller.scrollTop = Math.max(0, tops[index] - SLIDE_GAP);
                        return officeAgentRect(views[index].frame);
                    },
                    viewRect: () => (active >= 0 ? officeAgentRect(views[active].frame) : undefined),
                    matchRect: () => officeFindRect(),
                },
                navigation,
                setFit: applyFit,
                zoomBy: direction => { zoomTo(stepPdfZoom(scale, direction), undefined); },
                pageBy: delta => { goTo(active + delta); },
                find,
                clearMatch: () => highlightText(undefined),
                dispose: () => {
                    cleanAll();
                    handles.forEach(handle => handle.dispose());
                    for (const chart of chartInstances) {
                        if (!chart.isDisposed()) {
                            chart.dispose();
                        }
                    }
                    for (const url of mediaUrlCache.values()) {
                        if (url.startsWith('blob:')) {
                            URL.revokeObjectURL(url);
                        }
                    }
                },
            };
            return presentationView;
        } catch (error) {
            cleanAll();
            handles.forEach(handle => handle.dispose());
            throw error;
        }
    },
});
