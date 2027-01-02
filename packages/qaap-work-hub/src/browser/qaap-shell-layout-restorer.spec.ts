// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { FrontendApplication } from '@theia/core/lib/browser/frontend-application';
import { ShellLayoutRestorer } from '@theia/core/lib/browser/shell/shell-layout-restorer';
import {
    clearPreferDesktopIde,
    markPreferDesktopIde,
} from '@theia/qaap-shared-core/lib/common/qaap-mobile-work-surface-preference';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { QaapShellLayoutRestorer } from './qaap-shell-layout-restorer';

describe('QaapShellLayoutRestorer', () => {

    useSuiteJSDOM();

    let savedInflate: typeof ShellLayoutRestorer.prototype['inflate'];
    let savedStoreLayout: typeof ShellLayoutRestorer.prototype['storeLayout'];

    beforeEach(() => {
        document.body.className = '';
        const storage = new Map<string, string>();
        const sessionStorage = {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => { storage.set(key, value); },
            removeItem: (key: string) => { storage.delete(key); },
            clear: () => { storage.clear(); },
            key: () => null,
            length: 0,
        };
        Object.defineProperty(window, 'sessionStorage', { value: sessionStorage, configurable: true });
        (global as unknown as { sessionStorage: Storage }).sessionStorage = sessionStorage as Storage;
        clearPreferDesktopIde();
        savedInflate = (ShellLayoutRestorer.prototype as unknown as { inflate: typeof savedInflate }).inflate;
        savedStoreLayout = ShellLayoutRestorer.prototype.storeLayout;
    });

    afterEach(() => {
        (ShellLayoutRestorer.prototype as unknown as { inflate: typeof savedInflate }).inflate = savedInflate;
        ShellLayoutRestorer.prototype.storeLayout = savedStoreLayout;
        clearPreferDesktopIde();
    });

    function createRestorer(): QaapShellLayoutRestorer {
        return new QaapShellLayoutRestorer(
            {} as never,
            {} as never,
            {} as never,
        );
    }

    it('strips IDE regions on desktop Work Hub boot and avoids overwriting stored IDE layout', async () => {
        const inflatedInputs: string[] = [];
        let storedCount = 0;
        (ShellLayoutRestorer.prototype as unknown as { inflate(data: string): Promise<unknown> }).inflate = async (data: string) => {
            inflatedInputs.push(data);
            return {};
        };
        ShellLayoutRestorer.prototype.storeLayout = () => { storedCount += 1; };

        const restorer = createRestorer();
        const raw = JSON.stringify({
            mainPanel: { mainArea: { widgets: ['editor:a'] } },
            bottomPanel: { expanded: true },
            leftPanel: { type: 'sidepanel' },
            activeWidgetId: 'editor:a',
        });

        await (restorer as unknown as { inflate(data: string): Promise<unknown> }).inflate(raw);
        expect(inflatedInputs).to.have.length(1);
        const parsed = JSON.parse(inflatedInputs[0]);
        expect(parsed).to.not.have.property('mainPanel');
        expect(parsed).to.not.have.property('bottomPanel');
        expect(parsed).to.not.have.property('activeWidgetId');
        expect(parsed).to.have.property('leftPanel');

        restorer.storeLayout({} as FrontendApplication);
        expect(storedCount).to.equal(0);

        // Once the user switches to the classic IDE, storing the layout resumes.
        markPreferDesktopIde();
        restorer.storeLayout({} as FrontendApplication);
        expect(storedCount).to.equal(1);
    });

    it('keeps IDE regions intact when reloading into the classic desktop IDE', async () => {
        markPreferDesktopIde();
        const inflatedInputs: string[] = [];
        (ShellLayoutRestorer.prototype as unknown as { inflate(data: string): Promise<unknown> }).inflate = async (data: string) => {
            inflatedInputs.push(data);
            return {};
        };

        const restorer = createRestorer();
        const raw = JSON.stringify({ mainPanel: { widgets: ['editor:a'] }, bottomPanel: { expanded: true } });
        await (restorer as unknown as { inflate(data: string): Promise<unknown> }).inflate(raw);
        expect(inflatedInputs).to.deep.equal([raw]);
    });
});
