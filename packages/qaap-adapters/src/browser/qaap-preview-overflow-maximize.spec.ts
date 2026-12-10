// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { mountPreviewOverflowMenu, QaapPreviewOverflowMaximizeOption } from './qaap-preview-overflow-actions';

disableImportJSDOM();

describe('qaap-preview-overflow-actions maximize item', () => {
    let disableJSDOM: (() => void) | undefined;
    let restoreRaf: (() => void) | undefined;
    const disposers: Array<() => void> = [];

    before(() => {
        disableJSDOM = enableJSDOM();
        const globals = globalThis as unknown as { requestAnimationFrame?: (cb: () => void) => number };
        if (typeof globals.requestAnimationFrame !== 'function') {
            // No-op: the outside-click listener is not under test, and a deferred callback would
            // run after jsdom is torn down.
            globals.requestAnimationFrame = (): number => 0;
            restoreRaf = () => delete globals.requestAnimationFrame;
        }
    });

    afterEach(() => {
        disposers.splice(0).forEach(dispose => dispose());
        document.body.replaceChildren();
    });

    after(() => {
        restoreRaf?.();
        disableJSDOM?.();
        disableJSDOM = undefined;
    });

    function createAnchor(): HTMLElement {
        const anchor = document.createElement('button');
        document.body.append(anchor);
        return anchor;
    }

    function mount(maximize: QaapPreviewOverflowMaximizeOption | undefined, onClose: () => void = () => undefined): HTMLElement {
        const mounted = mountPreviewOverflowMenu({
            anchor: createAnchor(),
            getContext: () => ({
                getFrame: () => undefined,
                getCurrentUrl: () => '',
                reload: () => undefined,
                hardReload: () => undefined,
                openExternal: () => undefined,
                copyCurrentUrl: async () => undefined,
                clearHistory: () => undefined,
            }),
            onClose,
            maximize,
        });
        disposers.push(mounted.dispose);
        return mounted.menu;
    }

    it('omits the maximize item when the host gives no maximize option', () => {
        const menu = mount(undefined);
        const rows = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
        expect(rows[0].getAttribute('data-action')).to.equal('take-screenshot');
        expect(rows.some(row => row.textContent === 'Maximize' || row.textContent === 'Restore')).to.equal(false);
    });

    it('shows Maximize as the first item and toggles then closes the menu on click', () => {
        let maximized = false;
        let toggles = 0;
        let closes = 0;
        const menu = mount({
            isMaximized: () => maximized,
            toggle: () => { toggles++; maximized = !maximized; },
        }, () => closes++);
        const first = menu.querySelector<HTMLButtonElement>('[role="menuitem"]');
        expect(first?.textContent).to.equal('Maximize');

        first?.click();
        expect(toggles).to.equal(1);
        expect(closes).to.equal(1);
    });

    it('reads the label when the menu renders so it flips to Restore while maximized', () => {
        let maximized = true;
        const option: QaapPreviewOverflowMaximizeOption = {
            isMaximized: () => maximized,
            toggle: () => { maximized = !maximized; },
        };
        const restoreMenu = mount(option);
        expect(restoreMenu.querySelector('[role="menuitem"]')?.textContent).to.equal('Restore');

        maximized = false;
        const maximizeMenu = mount(option);
        expect(maximizeMenu.querySelector('[role="menuitem"]')?.textContent).to.equal('Maximize');
    });
});
