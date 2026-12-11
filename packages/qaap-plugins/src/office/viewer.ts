// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import {
    QAAP_OFFICE_APPEARANCE, QAAP_OFFICE_PICK, QAAP_OFFICE_PICK_AVAILABLE, QAAP_OFFICE_PICK_RESULT, type QaapOfficePickRequest, type QaapOfficePickResult,
} from '../common/qaap-office-apps';

const MAX_FILE_BYTES = 48 * 1024 * 1024;
const MAX_RECENT_FILES = 8;
export const MAX_FIND_RESULTS = 2000;

export type OfficeFit = 'width' | 'page' | 'actual';
export type OfficeMatch = (signal: AbortSignal) => void | Promise<void>;

export interface OfficeDocument {
    dispose(): void;
    setFit?(mode: OfficeFit): void;
    readonly navigation?: HTMLElement;
    readonly floatingControls?: HTMLElement;
    find?(query: string, signal: AbortSignal): OfficeMatch[] | Promise<OfficeMatch[]>;
    clearMatch?(): void;
}

export interface OfficeViewer {
    open(file: ArrayBuffer, viewport: HTMLElement, controls: HTMLElement): Promise<OfficeDocument>;
}

function element<T extends HTMLElement>(id: string): T {
    return document.getElementById(id) as T;
}

export function officeLabels(): DOMStringMap {
    return element('office-controls').dataset;
}

export function officeButton(text: string, action: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.addEventListener('click', action);
    return button;
}

export function addOutlineEntry(list: HTMLElement, title: string, depth: number, reveal: () => void): void {
    const button = officeButton(title, reveal);
    button.className = 'office-outline-entry';
    button.title = title;
    button.style.setProperty('--office-depth', String(Math.min(depth, 8)));
    list.append(button);
}

export function pageScale(viewport: HTMLElement, width: number, height: number, mode: OfficeFit): number {
    const fitWidth = Math.max(1, viewport.clientWidth - 24) / width;
    const fitHeight = Math.max(1, viewport.clientHeight - 24) / height;
    return mode === 'actual' ? 1 : Math.min(3, fitWidth, mode === 'page' ? fitHeight : Infinity);
}

export function markOfficeFit(mode?: OfficeFit): void {
    for (const button of element('office-fit').querySelectorAll<HTMLButtonElement>('button[data-fit]')) {
        button.setAttribute('aria-pressed', String(button.dataset.fit === mode));
    }
}

function installFind(): (view?: OfficeDocument) => void {
    const main = element('office-toolbar-main');
    const bar = element('office-search');
    const query = element<HTMLInputElement>('office-query');
    const count = element('office-search-count');
    const previous = element<HTMLButtonElement>('office-search-prev');
    const next = element<HTMLButtonElement>('office-search-next');
    const find = element<HTMLButtonElement>('office-find');
    const menuFind = element('office-menu-find');
    const options = element<HTMLDetailsElement>('office-menu');
    const files = element<HTMLDetailsElement>('office-files');
    let view: OfficeDocument | undefined;
    let matches: OfficeMatch[] = [];
    let index = 0;
    let search: AbortController | undefined;
    let reveal: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    element('office-find-shortcut').textContent = mac ? '⌘F' : 'Ctrl+F';

    const refresh = (): void => {
        previous.disabled = next.disabled = matches.length === 0;
        count.textContent = matches.length ? `${index + 1} / ${matches.length}` : query.value.trim() ? '0' : '';
    };
    const show = (): void => {
        refresh();
        reveal?.abort();
        reveal = new AbortController();
        const match = matches[index];
        if (match) {
            void Promise.resolve(match(reveal.signal)).catch(() => undefined);
        }
    };
    const reset = (): void => {
        clearTimeout(timer);
        search?.abort();
        reveal?.abort();
        view?.clearMatch?.();
        matches = [];
        index = 0;
        refresh();
    };
    const close = (): void => {
        main.hidden = false;
        bar.hidden = true;
        query.value = '';
        reset();
    };
    const open = (): void => {
        options.open = files.open = false;
        main.hidden = true;
        bar.hidden = false;
        query.focus();
        query.select();
    };
    const step = (direction: number): void => {
        if (matches.length) {
            index = (index + direction + matches.length) % matches.length;
            show();
        }
    };
    query.addEventListener('input', () => {
        reset();
        const term = query.value.trim().toLowerCase();
        if (!term) {
            return;
        }
        const controller = new AbortController();
        search = controller;
        count.textContent = '…';
        timer = setTimeout(async () => {
            try {
                const results = await view?.find?.(term, controller.signal);
                if (!controller.signal.aborted) {
                    matches = results ?? [];
                    show();
                }
            } catch {
                if (!controller.signal.aborted) {
                    refresh();
                }
            }
        }, 140);
    });
    query.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
        }
    });
    find.addEventListener('click', open);
    menuFind.addEventListener('click', open);
    previous.addEventListener('click', () => step(-1));
    next.addEventListener('click', () => step(1));
    element('office-search-close').addEventListener('click', () => {
        close();
        find.focus();
    });
    document.addEventListener('keydown', event => {
        if (view?.find && (mac ? event.metaKey : event.ctrlKey) && event.key.toLowerCase() === 'f') {
            event.preventDefault();
            open();
        } else if (event.key === 'Escape' && !bar.hidden) {
            close();
            find.focus();
        }
    });
    return newView => {
        close();
        view = newView;
        find.hidden = menuFind.hidden = !view?.find;
    };
}

/** The file picker and application state live inside the sandboxed tab. */
export function startOfficeViewer(viewer: OfficeViewer): void {
    const input = element<HTMLInputElement>('office-input');
    const pick = element<HTMLButtonElement>('office-pick');
    const drop = element('office-drop');
    const header = element('office-toolbar');
    const filename = element('office-filename');
    const files = element<HTMLDetailsElement>('office-files');
    const recent = element('office-recent');
    const menu = element<HTMLDetailsElement>('office-menu');
    const layout = element('office-layout');
    const navigation = element('office-navigation');
    const navigationToggle = element<HTMLButtonElement>('office-navigation-toggle');
    const fit = element('office-fit');
    const fitButtons = [...fit.querySelectorAll<HTMLButtonElement>('button[data-fit]')];
    const controls = element('office-controls');
    const content = element('office-content');
    const floatingControls = element('office-floating-controls');
    const status = element('office-status');
    const error = element('office-error');
    const setSearchView = installFind();
    let active = false;
    let queuedFile: File | undefined;
    let view: OfficeDocument | undefined;
    let recentFiles: File[] = [];
    let currentFile: File | undefined;
    let pickerRequest = 0;
    let pendingPicker: number | undefined;
    let pickerTimer: ReturnType<typeof setTimeout> | undefined;
    let nativePicker = false;
    const handles = new WeakMap<File, number>();
    let fitMode: OfficeFit = 'width';

    const setNavigation = (visible: boolean): void => {
        navigation.hidden = !visible;
        navigationToggle.setAttribute('aria-expanded', String(visible));
    };
    const open = async (file: File | undefined): Promise<void> => {
        if (!file) {
            return;
        }
        if (active) {
            queuedFile = file;
            return;
        }
        error.textContent = '';
        if (!file.name.toLowerCase().endsWith(input.accept)) {
            error.textContent = error.dataset.format ?? '';
            return;
        }
        if (file.size > MAX_FILE_BYTES) {
            error.textContent = error.dataset.size ?? '';
            return;
        }
        active = pick.disabled = true;
        status.hidden = false;
        // Start the renderer in a measured viewport. Keep any already opened file visible during replacement.
        if (!view) {
            layout.hidden = false;
            drop.hidden = true;
        }
        const candidate = document.createElement('section');
        candidate.className = 'office-viewport office-loading';
        const candidateControls = document.createElement('div');
        candidateControls.className = 'office-view-controls';
        content.append(candidate);
        try {
            const data = await file.arrayBuffer();
            if (input.accept !== '.pdf') {
                checkOfficeArchive(data);
            }
            const newView = await viewer.open(data, candidate, candidateControls);
            setSearchView(newView);
            view?.dispose();
            view = newView;
            content.replaceChildren(candidate);
            content.scrollTo(0, 0);
            controls.replaceChildren(candidateControls);
            floatingControls.replaceChildren(...(view.floatingControls ? [view.floatingControls] : []));
            candidate.classList.remove('office-loading');
            currentFile = file;
            filename.textContent = filename.title = file.name;
            drop.hidden = true;
            layout.hidden = header.hidden = false;
            navigationToggle.hidden = !view.navigation;
            navigation.replaceChildren(...(view.navigation ? [view.navigation] : []));
            setNavigation(false);
            fit.hidden = !view.setFit;
            markOfficeFit(fitMode);
            view.setFit?.(fitMode);

            const openedHandle = handles.get(file);
            const otherFiles = recentFiles.filter(item => {
                if (openedHandle !== undefined && handles.get(item) === openedHandle) {
                    return false;
                }
                return item.name !== file.name || item.lastModified !== file.lastModified || item.size !== file.size;
            });
            recentFiles = [file, ...otherFiles].slice(0, MAX_RECENT_FILES);
            let recentBytes = 0;
            recentFiles = recentFiles.filter(item => (recentBytes += item.size) <= MAX_FILE_BYTES * 2);
            recent.replaceChildren(...recentFiles.map(item => {
                const button = officeButton(item.name, () => {
                    files.open = false;
                    if (item !== file) {
                        void open(item);
                    }
                });
                button.title = item.name;
                if (item === file) {
                    button.setAttribute('aria-current', 'true');
                }
                return button;
            }));
        } catch {
            candidate.remove();
            if (!queuedFile) {
                error.textContent = error.dataset.open ?? '';
            }
        } finally {
            status.hidden = true;
            active = pick.disabled = false;
            const next = queuedFile;
            queuedFile = undefined;
            if (next) {
                void open(next);
            }
            if (!view && !active) {
                layout.hidden = true;
                drop.hidden = false;
            }
        }
    };

    const selectFile = (): void => {
        try {
            if (typeof input.showPicker === 'function') {
                input.showPicker();
            } else {
                input.click();
            }
        } catch {
            error.textContent = error.dataset.picker ?? '';
        }
    };
    const fallbackPicker = (): void => {
        pendingPicker = undefined;
        nativePicker = false;
        selectFile();
    };
    const openPicker = (reload: boolean): void => {
        files.open = menu.open = false;
        if (active || pendingPicker !== undefined) {
            return;
        }
        error.textContent = '';
        if (!nativePicker) {
            selectFile();
            return;
        }
        const requestId = ++pickerRequest;
        pendingPicker = requestId;
        const handle = reload && currentFile ? handles.get(currentFile) : undefined;
        const request: QaapOfficePickRequest = { type: QAAP_OFFICE_PICK, requestId, handle };
        window.parent.postMessage(request, '*');
        // Wait only for the host to acknowledge. An open system dialog can wait for the user.
        pickerTimer = setTimeout(fallbackPicker, 1000);
    };
    for (const id of ['office-pick', 'office-replace', 'office-reload']) {
        element(id).addEventListener('click', () => openPicker(id === 'office-reload'));
    }
    window.addEventListener('message', (event: MessageEvent) => {
        if (event.source !== window.parent || !event.data) {
            return;
        }
        if (event.data.type === QAAP_OFFICE_APPEARANCE) {
            const scheme = event.data.scheme;
            if (scheme === 'light' || scheme === 'dark') {
                document.documentElement.dataset.officeScheme = scheme;
            }
            return;
        }
        if (event.data.type === QAAP_OFFICE_PICK_AVAILABLE) {
            nativePicker = true;
            return;
        }
        if (pendingPicker === undefined || event.data.type !== QAAP_OFFICE_PICK_RESULT || event.data.requestId !== pendingPicker) {
            return;
        }
        clearTimeout(pickerTimer);
        const result = event.data as QaapOfficePickResult;
        if (result.status === 'picking') {
            return;
        }
        pendingPicker = undefined;
        if (result.status === 'opened' && result.file instanceof File) {
            handles.set(result.file, result.handle);
            void open(result.file);
        } else if (result.status === 'fallback' || result.status === 'opened') {
            fallbackPicker();
        }
    });
    input.addEventListener('change', () => {
        void open(input.files?.[0]);
        input.value = '';
    });
    for (const button of fitButtons) {
        button.addEventListener('click', () => {
            fitMode = button.dataset.fit as OfficeFit;
            markOfficeFit(fitMode);
            menu.open = false;
            view?.setFit?.(fitMode);
        });
    }
    navigationToggle.addEventListener('click', () => setNavigation(navigation.hidden));
    for (const popup of [files, menu]) {
        document.addEventListener('pointerdown', event => {
            if (event.target instanceof Node && !popup.contains(event.target)) {
                popup.open = false;
            }
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && popup.open) {
                popup.open = false;
                popup.querySelector('summary')?.focus();
            }
        });
    }
    document.addEventListener('dragover', event => {
        if (event.dataTransfer?.types.includes('Files')) {
            event.preventDefault();
        }
    });
    document.addEventListener('drop', event => {
        event.preventDefault();
        void open(event.dataTransfer?.files[0]);
    });
    // The local preview never navigates the iframe to a link owned by the document.
    document.addEventListener('click', event => {
        if (event.target instanceof Element && event.target.closest('a, area')) {
            event.preventDefault();
        }
    }, { capture: true });
    window.addEventListener('pagehide', () => {
        clearTimeout(pickerTimer);
        setSearchView(undefined);
        view?.dispose();
    }, { once: true });
}

export function addOfficePager(
    controls: HTMLElement,
    count: number,
    render: (index: number) => void | Promise<void>,
): (index: number) => void {
    const labels = element('office-controls').dataset;
    const pager = document.createElement('div');
    pager.className = 'office-pager';
    const previous = document.createElement('button');
    previous.type = 'button';
    previous.textContent = '‹';
    previous.setAttribute('aria-label', labels.previous ?? '');
    const next = document.createElement('button');
    next.type = 'button';
    next.textContent = '›';
    next.setAttribute('aria-label', labels.next ?? '');
    const position = document.createElement('span');
    position.setAttribute('aria-live', 'polite');
    let index = 0;
    let rendering = false;

    const refresh = (): void => {
        position.textContent = `${index + 1} / ${count}`;
        previous.disabled = rendering || index === 0;
        next.disabled = rendering || index >= count - 1;
    };
    const go = async (delta: number): Promise<void> => {
        const target = index + delta;
        if (rendering || target < 0 || target >= count) {
            return;
        }
        rendering = true;
        refresh();
        try {
            await render(target);
            index = target;
            element('office-error').textContent = '';
        } catch {
            const error = element('office-error');
            error.textContent = error.dataset.open ?? '';
        } finally {
            rendering = false;
            refresh();
        }
    };
    previous.addEventListener('click', () => { void go(-1); });
    next.addEventListener('click', () => { void go(1); });
    refresh();
    pager.append(previous, position, next);
    controls.append(pager);
    return current => {
        index = current;
        refresh();
    };
}

/** Inspect the ZIP central directory before handing an Office file to a renderer. */
function checkOfficeArchive(data: ArrayBuffer): void {
    const view = new DataView(data);
    let footer = view.byteLength - 22;
    const searchLimit = Math.max(0, footer - 65535);
    while (footer >= searchLimit
        && (view.getUint32(footer, true) !== 0x06054b50 || footer + 22 + view.getUint16(footer + 20, true) !== view.byteLength)) {
        footer--;
    }
    if (footer < searchLimit) {
        throw new Error('Missing ZIP directory');
    }
    const count = view.getUint16(footer + 10, true);
    let offset = view.getUint32(footer + 16, true);
    const end = offset + view.getUint32(footer + 12, true);
    if (!count || count > 10000 || end !== footer || view.getUint32(footer + 4, true) !== 0 || view.getUint16(footer + 8, true) !== count) {
        throw new Error('Invalid ZIP directory');
    }
    let expanded = 0;
    for (let index = 0; index < count; index++) {
        if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) {
            throw new Error('Invalid ZIP entry');
        }
        expanded += view.getUint32(offset + 24, true);
        if (expanded > 128 * 1024 * 1024) {
            throw new Error('Expanded Office file is too large');
        }
        offset += 46 + view.getUint16(offset + 28, true) + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
    }
    if (offset !== end) {
        throw new Error('Invalid ZIP size');
    }
}
