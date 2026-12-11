// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { renderAsync } from 'docx-preview';
import { createPdfControls, stepPdfZoom } from './pdf-controls';
import { bindOfficePageSelection } from './office-selection';
import { officeAgentNumbers, officeAgentRect, readOfficeUnits } from './office-agent';
import { findTextOffsets, highlightText, officeFindRect, textRange } from './office-text-search';
import { addOutlineEntry, MAX_FIND_RESULTS, OfficeFit, OfficeMatch, officeLabels, pageScale, startOfficeViewer } from './viewer';

interface WordStyle {
    readonly id?: string;
    readonly paragraphProps?: { readonly outlineLevel?: number };
}

startOfficeViewer({
    async open(file, viewport) {
        const documentView = document.createElement('div');
        documentView.className = 'office-document';
        viewport.append(documentView);
        const doc: { stylesPart?: { styles: WordStyle[] } } = await renderAsync(file, documentView, undefined, {
            renderAltChunks: false,
            ignoreLastRenderedPageBreak: false,
            useBase64URL: true,
        });

        const navigation = document.createElement('div');
        navigation.className = 'office-navigation-panel';
        navigation.setAttribute('aria-label', officeLabels().outline ?? '');
        const levels = new Map<string, number>();
        for (const style of doc.stylesPart?.styles ?? []) {
            const level = style.paragraphProps?.outlineLevel;
            if (style.id && level !== undefined && level >= 0 && level <= 8) {
                const name = style.id.replace(/[ .]+/g, '-').replace(/&+/g, 'and').toLowerCase();
                levels.set(`docx_${name}`, level);
            }
        }
        const paragraphs = [...documentView.querySelectorAll('p')];
        for (const paragraph of paragraphs) {
            for (const name of paragraph.classList) {
                const builtIn = /^docx_heading-?([1-9])$/.exec(name);
                const level = levels.get(name) ?? (builtIn ? Number(builtIn[1]) - 1 : undefined);
                const title = paragraph.textContent?.trim();
                if (level !== undefined && title) {
                    addOutlineEntry(navigation, title, level, () => paragraph.scrollIntoView({ block: 'start', inline: 'nearest' }));
                    break;
                }
            }
        }
        if (!navigation.childElementCount) {
            const empty = document.createElement('p');
            empty.textContent = officeLabels().noOutline ?? '';
            navigation.append(empty);
        }

        const pages = [...documentView.querySelectorAll<HTMLElement>('section.docx')];
        const pageNumbers = new Map(pages.map((section, index) => [section, index + 1]));
        const pageLabel = officeLabels().page ?? '';
        pages.forEach((section, index) => {
            section.setAttribute('aria-label', `${pageLabel} ${index + 1}`);
            section.tabIndex = 0;
        });
        const disposeSelection = bindOfficePageSelection(viewport, documentView, pageLabel, target => {
            const section = target.closest<HTMLElement>('section.docx');
            const number = section ? pageNumbers.get(section) : undefined;
            return section && number ? { element: section, number, text: () => section.innerText } : undefined;
        });
        const page = pages[0];
        const scroller = viewport.parentElement!;
        let mode: OfficeFit | number = 'width';
        let current = 1;
        const scaleOf = (): number => {
            if (typeof mode === 'number') {
                return mode;
            }
            const style = page ? getComputedStyle(page) : undefined;
            const height = style ? parseFloat(style.minHeight) || page.offsetHeight : 0;
            return pageScale(scroller, page?.offsetWidth ?? 1, height, mode);
        };
        const resize = (): void => {
            if (page && scroller.clientWidth && scroller.clientHeight) {
                documentView.style.zoom = String(scaleOf());
                footer?.setZoom(scaleOf(), mode === 'width' || mode === 'page');
            }
        };
        const applyZoom = (next: OfficeFit | number): void => {
            // Keep the reader at the same place in the document while the page size changes.
            const ratio = documentView.offsetHeight ? scroller.scrollTop / documentView.offsetHeight : 0;
            mode = next;
            resize();
            scroller.scrollTop = ratio * documentView.offsetHeight;
        };
        const goTo = (number: number): void => {
            pages[number - 1]?.scrollIntoView({ block: 'start', inline: 'nearest' });
            current = number;
            footer?.setPage(number);
        };
        const onScroll = (): void => {
            // The current page is the last one whose top has reached the top of the viewport.
            const top = scroller.getBoundingClientRect().top + 18;
            let index = 0;
            for (let candidate = 0; candidate < pages.length; candidate++) {
                if (pages[candidate].getBoundingClientRect().top <= top) {
                    index = candidate;
                }
            }
            if (pages.length && index + 1 !== current) {
                current = index + 1;
                footer?.setPage(current);
            }
        };
        const footer = pages.length ? createPdfControls(
            pages.length,
            goTo,
            direction => applyZoom(stepPdfZoom(scaleOf(), direction)),
            () => applyZoom(mode === 'width' ? 'page' : 'width'),
        ) : undefined;
        footer?.setPage(1);
        const observer = new ResizeObserver(resize);
        observer.observe(scroller);
        scroller.addEventListener('scroll', onScroll, { passive: true });
        resize();
        return {
            navigation,
            floatingControls: footer?.element,
            agent: {
                location: () => (pages.length ? { page: current, label: `page ${current} of ${pages.length}` } : undefined),
                counts: () => ({ pages: pages.length }),
                read: async range => {
                    if (range && range.kind !== 'pages') {
                        throw new Error('A Word document is read by page: use "page 3" or "pages 2-4".');
                    }
                    const from = range?.kind === 'pages' ? range.from : current;
                    const to = range?.kind === 'pages' ? range.to : from;
                    return readOfficeUnits('Page', officeAgentNumbers(from, to, pages.length, 'page'), async number => pages[number - 1].innerText);
                },
                goto: async target => {
                    if (target.page === undefined) {
                        throw new Error('A Word document moves by page: use "page N".');
                    }
                    const section = pages[target.page - 1];
                    if (!section) {
                        throw new Error(`There is no page ${target.page} in this document (it has ${pages.length}).`);
                    }
                    goTo(target.page);
                    return officeAgentRect(section);
                },
                viewRect: () => {
                    const section = pages[current - 1];
                    return section ? officeAgentRect(section) : undefined;
                },
                matchRect: () => officeFindRect(),
            },
            setFit(next) {
                applyZoom(next);
            },
            pageBy(delta) {
                goTo(Math.min(pages.length, Math.max(1, current + delta)));
            },
            zoomBy(direction) {
                applyZoom(stepPdfZoom(scaleOf(), direction));
            },
            find(query) {
                const results: OfficeMatch[] = [];
                for (const paragraph of paragraphs) {
                    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
                    const nodes: Text[] = [];
                    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                        nodes.push(node as Text);
                    }
                    const text = nodes.map(node => node.data).join('');
                    for (const [start, end] of findTextOffsets(text, query)) {
                        results.push(() => highlightText(textRange(nodes, start, end)));
                        if (results.length >= MAX_FIND_RESULTS) {
                            return results;
                        }
                    }
                }
                return results;
            },
            clearMatch: () => highlightText(undefined),
            dispose: () => {
                disposeSelection();
                observer.disconnect();
                scroller.removeEventListener('scroll', onScroll);
                documentView.replaceChildren();
            },
        };
    },
});
