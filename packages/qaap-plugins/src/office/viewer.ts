// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

const MAX_FILE_BYTES = 48 * 1024 * 1024;

export interface OfficeViewer {
    open(file: ArrayBuffer, viewport: HTMLElement, controls: HTMLElement): Promise<() => void>;
}

function element<T extends HTMLElement>(id: string): T {
    return document.getElementById(id) as T;
}

/** The file picker and application state live inside the sandboxed tab. */
export function startOfficeViewer(viewer: OfficeViewer): void {
    const input = element<HTMLInputElement>('office-input');
    const pick = element<HTMLButtonElement>('office-pick');
    const drop = element<HTMLElement>('office-drop');
    const header = element<HTMLElement>('office-file');
    const filename = element<HTMLElement>('office-filename');
    const controls = element<HTMLElement>('office-controls');
    const content = element<HTMLElement>('office-content');
    const status = element<HTMLElement>('office-status');
    const error = element<HTMLElement>('office-error');
    let active = false;
    let disposeDocument: (() => void) | undefined;

    const open = async (file: File | undefined): Promise<void> => {
        if (!file || active) {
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
        active = true;
        pick.disabled = true;
        status.hidden = false;
        // Leave the previous file visible if a replacement cannot be opened.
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
            const disposeCandidate = await viewer.open(data, candidate, candidateControls);
            disposeDocument?.();
            disposeDocument = disposeCandidate;
            content.replaceChildren(candidate);
            controls.replaceChildren(candidateControls);
            candidate.classList.remove('office-loading');
            filename.textContent = file.name;
            filename.title = file.name;
            header.hidden = false;
            drop.hidden = true;
            pick.textContent = pick.dataset.replace ?? '';
        } catch {
            candidate.remove();
            error.textContent = error.dataset.open ?? '';
        } finally {
            status.hidden = true;
            pick.disabled = false;
            active = false;
        }
    };

    pick.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
        void open(input.files?.[0]);
        input.value = '';
    });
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
    window.addEventListener('pagehide', () => disposeDocument?.(), { once: true });
}

export function addOfficePager(controls: HTMLElement, count: number, render: (index: number) => void | Promise<void>): void {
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
