// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import {
    QAAP_OFFICE_AGENT_READY, QAAP_OFFICE_AGENT_RESULT, QAAP_OFFICE_APPEARANCE, QAAP_OFFICE_DOCUMENT, QAAP_OFFICE_PICK, QAAP_OFFICE_PICK_AVAILABLE, QAAP_OFFICE_PICK_RESULT, QAAP_OFFICE_UNSAVED,
    type QaapOfficePickRequest, type QaapOfficePickResult, isQaapOfficeAgentCommand, type QaapOfficeAgentCommand,
    type QaapOfficeDocumentNotice, type QaapOfficeDocumentSource,
} from '../common/qaap-office-apps';
import { type OfficeAgentAdapter, resetOfficeAgentFind, runOfficeAgentOp, setOfficeAgentAura } from './office-agent';

const MAX_FILE_BYTES = 48 * 1024 * 1024;
const MAX_RECENT_FILES = 8;
export const MAX_FIND_RESULTS = 2000;

export type OfficeFit = 'width' | 'page' | 'actual';
export type OfficeMatch = (signal: AbortSignal) => void | Promise<void>;

export interface OfficeDocument {
    dispose(): void;
    reload?(): Promise<void>;
    /** The bytes of a document with changes that are not in any file. */
    unsaved?(): ArrayBuffer | undefined;
    /** The project file this document saves to. */
    workspacePath?(): Promise<string | undefined>;
    edit?(args: Readonly<Record<string, unknown>>): Promise<void>;
    /** What the agent operations need from this format: location, pages/slides/sheets, reads and moves. */
    readonly agent?: OfficeAgentAdapter;
    setFit?(mode: OfficeFit): void;
    readonly navigation?: HTMLElement;
    readonly floatingControls?: HTMLElement;
    find?(query: string, signal: AbortSignal): OfficeMatch[] | Promise<OfficeMatch[]>;
    clearMatch?(): void;
    /** Moves by one page or slide; used by the floating bar and the PageUp / PageDown shortcuts. */
    pageBy?(delta: number): void;
    /** Zooms one step in or out; used by the floating bar and the Ctrl/Cmd +, - shortcuts. */
    zoomBy?(direction: -1 | 1): void;
}

const FLOATING_HIDE_DELAY = 1500;
const FLOATING_REVEAL_EDGE = 80;

/** A document that is not a project file yet: a new one, or one opened from this computer. */
export interface OfficeDraft {
    /** Names this document to the host when it is saved. */
    readonly token: number;
    /** It was left with changes that are in no file, and is opened again. */
    readonly unsaved: boolean;
    /** The document has changes that are only in this viewer, or no longer has. */
    changed(unsaved: boolean): void;
    /** It is now the project file with this name. */
    saved(name: string, data: ArrayBuffer): void;
}

export interface OfficeViewer {
    blank?(sheet: string): Promise<ArrayBuffer>;
    /** Opens a project file again, by its path. */
    openPath?(path: string): Promise<void>;
    open(file: ArrayBuffer, viewport: HTMLElement, controls: HTMLElement, workspaceToken?: number, entries?: readonly string[], draft?: OfficeDraft): Promise<OfficeDocument>;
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
    let nativePicker = false;
    let floatingTimer: ReturnType<typeof setTimeout> | undefined;
    const handles = new WeakMap<File, number>();
    const workspacePaths = new WeakMap<File, string>();
    /** Documents left with changes that are in no file: Files holds their only copy. */
    const keptUnsaved = new WeakSet<File>();
    let fitMode: OfficeFit = 'width';

    const setNavigation = (visible: boolean): void => {
        navigation.hidden = !visible;
        navigationToggle.setAttribute('aria-expanded', String(visible));
    };
    const rememberPath = (file: File): void => {
        void view?.workspacePath?.().then(path => {
            if (path) {
                workspacePaths.set(file, path);
            }
        }, () => undefined);
    };
    /** Tells the host whether closing would lose something: in the open document, or in one left in Files. */
    const reportUnsaved = (open: boolean): void => {
        const unsaved = open || recentFiles.some(item => item !== currentFile && keptUnsaved.has(item));
        window.parent.postMessage({ type: QAAP_OFFICE_UNSAVED, unsaved }, '*');
    };
    const showRecent = (): void => {
        recent.replaceChildren(...recentFiles.map(item => {
            const button = officeButton(item.name, () => {
                files.open = false;
                const path = workspacePaths.get(item);
                if (item === currentFile) {
                    return;
                }
                // A project file is read again from the project, so it keeps saving there.
                if (path && viewer.openPath) {
                    viewer.openPath(path).catch(() => open(item));
                } else {
                    void open(item);
                }
            });
            button.title = item.name;
            if (item === currentFile) {
                button.setAttribute('aria-current', 'true');
            }
            return button;
        }));
    };
    /** Opens `file` in the viewer; resolves true when it is now the open document. */
    // Counts every document the viewer shows; the host drops any notice older than the one it holds.
    let documentToken = 0;
    const open = async (file: File | undefined, source: QaapOfficeDocumentSource = 'user'): Promise<boolean> => {
        if (!file) {
            return false;
        }
        if (active) {
            queuedFile = file;
            return false;
        }
        error.textContent = '';
        if (!file.name.toLowerCase().endsWith(input.accept)) {
            error.textContent = error.dataset.format ?? '';
            return false;
        }
        if (file.size > MAX_FILE_BYTES) {
            error.textContent = error.dataset.size ?? '';
            return false;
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
            const entries = input.accept !== '.pdf' ? checkOfficeArchive(data) : [];
            const token = documentToken + 1;
            const draft: OfficeDraft = {
                token, unsaved: keptUnsaved.has(file),
                changed: reportUnsaved,
                saved: (name, bytes) => {
                    const written = new File([bytes], name, { type: file.type });
                    recentFiles = recentFiles.map(item => item === currentFile ? written : item);
                    currentFile = written;
                    filename.textContent = filename.title = name;
                    rememberPath(written);
                    showRecent();
                    window.parent.postMessage({ type: QAAP_OFFICE_DOCUMENT, name, source, token } satisfies QaapOfficeDocumentNotice, '*');
                },
            };
            const newView = await viewer.open(data, candidate, candidateControls, source === 'agent' ? token : undefined, entries, source === 'user' ? draft : undefined);
            setSearchView(newView);
            // A document with changes that are in no file stays in Files, so opening another one never loses them.
            const left = view?.unsaved?.();
            if (left && currentFile) {
                const kept = new File([left], currentFile.name, { type: currentFile.type });
                keptUnsaved.add(kept);
                recentFiles = recentFiles.map(item => item === currentFile ? kept : item);
            }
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
                if (item === file) {
                    return false;
                }
                if (openedHandle !== undefined && handles.get(item) === openedHandle) {
                    return false;
                }
                return keptUnsaved.has(item) || item.name !== file.name || item.lastModified !== file.lastModified || item.size !== file.size;
            });
            let recentBytes = 0;
            recentFiles = [file, ...otherFiles].filter((item, index) => keptUnsaved.has(item)
                || index < MAX_RECENT_FILES && (recentBytes += item.size) <= MAX_FILE_BYTES * 2);
            showRecent();
            reportUnsaved(source === 'user' && draft.unsaved);
            resetOfficeAgentFind();
            // Before the agent's result (same window, same order), so the host knows the new document first.
            const notice: QaapOfficeDocumentNotice = { type: QAAP_OFFICE_DOCUMENT, name: file.name, source, token: ++documentToken };
            window.parent.postMessage(notice, '*');
            // After the notice: the host answers for the document it knows.
            if (source === 'agent') {
                rememberPath(file);
            }
            return true;
        } catch {
            candidate.remove();
            if (!queuedFile) {
                error.textContent = error.dataset.open ?? '';
            }
            return false;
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

    // Opening the picker must run synchronously inside the click: any await before it loses the user activation.
    const selectFile = (): void => {
        try {
            if (typeof input.click === 'function') {
                input.value = '';
                input.click();
            } else {
                input.showPicker?.();
            }
        } catch {
            error.textContent = error.dataset.picker ?? '';
        }
    };
    const openPicker = (reload: boolean): void => {
        files.open = menu.open = false;
        if (active) {
            return;
        }
        error.textContent = '';
        if (reload && view?.reload) {
            void view.reload().catch(() => { error.textContent = error.dataset.open ?? ''; });
            return;
        }
        // Only "Reload from disk" of a file that has a stored host handle uses the native handle round trip.
        const handle = reload && nativePicker && currentFile ? handles.get(currentFile) : undefined;
        if (handle === undefined || pendingPicker !== undefined) {
            selectFile();
            return;
        }
        const requestId = ++pickerRequest;
        pendingPicker = requestId;
        const request: QaapOfficePickRequest = { type: QAAP_OFFICE_PICK, requestId, handle };
        window.parent.postMessage(request, '*');
    };
    const create = document.querySelector<HTMLButtonElement>('#office-create-book');
    if (create) {
        create.onclick = () => {
            files.open = menu.open = false;
            void viewer.blank?.('Sheet1').then(bytes => {
                const names = new Set(recentFiles.map(item => item.name));
                const base = create.dataset.name ?? 'Untitled';
                let name = `${base}${input.accept}`;
                for (let index = 2; names.has(name); index++) {
                    name = `${base} ${index}${input.accept}`;
                }
                const file = new File([bytes], name);
                return open(file);
            }).catch(() => { error.textContent = error.dataset.open ?? ''; });
        };
    }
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
        pendingPicker = undefined;
        const result = event.data as QaapOfficePickResult;
        if (result.status === 'opened' && result.file instanceof File) {
            handles.set(result.file, result.handle);
            void open(result.file);
        }
        // A fallback or a cancelled dialog needs no message: the user can choose Reload again.
    });
    input.addEventListener('change', () => {
        void open(input.files?.[0]);
        input.value = '';
    });
    // Zoom and page shortcuts act only on viewers that declare them; spreadsheets keep their own arrow keys.
    document.addEventListener('keydown', event => {
        if (!view || event.defaultPrevented || event.altKey) {
            return;
        }
        const target = event.target;
        if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) {
            return;
        }
        const commandKey = event.metaKey || event.ctrlKey;
        if (commandKey && (event.key === '+' || event.key === '=' || event.key === '-') && view.zoomBy) {
            event.preventDefault();
            view.zoomBy(event.key === '-' ? -1 : 1);
        } else if (commandKey && event.key === '0' && view.setFit) {
            event.preventDefault();
            fitMode = 'width';
            markOfficeFit(fitMode);
            view.setFit(fitMode);
        } else if (!commandKey && (event.key === 'PageDown' || event.key === 'PageUp') && view.pageBy) {
            event.preventDefault();
            view.pageBy(event.key === 'PageDown' ? 1 : -1);
        }
    });
    for (const button of fitButtons) {
        button.addEventListener('click', () => {
            fitMode = button.dataset.fit as OfficeFit;
            markOfficeFit(fitMode);
            menu.open = false;
            view?.setFit?.(fitMode);
        });
    }
    navigationToggle.addEventListener('click', () => setNavigation(!!navigation.hidden));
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
    // The floating page bar fades in while the document scrolls or the pointer nears the bottom edge, and fades out after a pause.
    const hideFloating = (): void => {
        const bar = floatingControls.firstElementChild;
        if (bar && (bar.matches(':hover') || bar.contains(document.activeElement))) {
            floatingTimer = setTimeout(hideFloating, FLOATING_HIDE_DELAY);
            return;
        }
        floatingControls.classList.remove('is-visible');
    };
    const revealFloating = (): void => {
        floatingControls.classList.add('is-visible');
        clearTimeout(floatingTimer);
        floatingTimer = setTimeout(hideFloating, FLOATING_HIDE_DELAY);
    };
    content.addEventListener('scroll', revealFloating, { capture: true, passive: true });
    document.addEventListener('mousemove', event => {
        if (event.clientY >= document.documentElement.clientHeight - FLOATING_REVEAL_EDGE) {
            revealFloating();
        }
    }, { passive: true });
    window.addEventListener('pagehide', () => {
        clearTimeout(floatingTimer);
        setSearchView(undefined);
        view?.dispose();
    }, { once: true });
    // Agent commands from the Work Hub host. Every command except `aura` gets exactly one result, matched by requestId.
    const replyAgent = (requestId: number, outcome: { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly error: string }): void => {
        window.parent.postMessage({ type: QAAP_OFFICE_AGENT_RESULT, requestId, ...outcome }, '*');
    };
    const runAgent = async (command: QaapOfficeAgentCommand): Promise<void> => {
        if (command.op === 'aura') {
            const holdMs = command.args?.holdMs;
            setOfficeAgentAura(command.args?.active === true, typeof holdMs === 'number' ? holdMs : undefined);
            return;
        }
        try {
            if (command.op === 'blank') {
                if (!viewer.blank || typeof command.args?.sheet !== 'string') {
                    throw new Error('Expected a spreadsheet viewer.');
                }
                replyAgent(command.requestId, { ok: true, result: await viewer.blank(command.args.sheet) });
                return;
            }
            if (command.op === 'edit') {
                if (!view?.edit || active || command.args?.token !== documentToken) {
                    throw new Error('Open the editable workspace workbook first.');
                }
                await view.edit(command.args);
                resetOfficeAgentFind();
                replyAgent(command.requestId, { ok: true, result: await runOfficeAgentOp(view, 'state', {}, command.label) });
                return;
            }
            if (command.op === 'load') {
                if (active || !command.file) {
                    throw new Error('The viewer is busy opening another file.');
                }
                if (!await open(command.file, 'agent') || !view) {
                    throw new Error(error.dataset.open || 'The document could not be opened.');
                }
                replyAgent(command.requestId, { ok: true, result: await runOfficeAgentOp(view, 'state', {}, command.label) });
                return;
            }
            replyAgent(command.requestId, { ok: true, result: await runOfficeAgentOp(view, command.op, command.args ?? {}, command.label) });
        } catch (failure) {
            replyAgent(command.requestId, { ok: false, error: failure instanceof Error ? failure.message : String(failure) });
        }
    };
    window.addEventListener('message', (event: MessageEvent) => {
        if (event.source === window.parent && isQaapOfficeAgentCommand(event.data)) {
            void runAgent(event.data);
        }
    });
    window.parent.postMessage({ type: QAAP_OFFICE_AGENT_READY }, '*');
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
function checkOfficeArchive(data: ArrayBuffer): string[] {
    const names: string[] = [];
    const decoder = new TextDecoder();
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
        names.push(decoder.decode(new Uint8Array(data, offset + 46, view.getUint16(offset + 28, true))));
        expanded += view.getUint32(offset + 24, true);
        if (expanded > 128 * 1024 * 1024) {
            throw new Error('Expanded Office file is too large');
        }
        offset += 46 + view.getUint16(offset + 28, true) + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
    }
    if (offset !== end) {
        throw new Error('Invalid ZIP size');
    }
    return names;
}
