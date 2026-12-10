// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import { renderAsync } from 'docx-preview';
import { bindOfficePageSelection } from './office-selection';
import { findTextOffsets, highlightText, textRange } from './office-text-search';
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
        let mode: OfficeFit = 'width';
        const resize = (): void => {
            if (page && scroller.clientWidth && scroller.clientHeight) {
                const style = getComputedStyle(page);
                const height = parseFloat(style.minHeight) || page.offsetHeight;
                documentView.style.zoom = String(pageScale(scroller, page.offsetWidth, height, mode));
            }
        };
        const observer = new ResizeObserver(resize);
        observer.observe(scroller);
        return {
            navigation,
            setFit(next) {
                mode = next;
                resize();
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
                documentView.replaceChildren();
            },
        };
    },
});
