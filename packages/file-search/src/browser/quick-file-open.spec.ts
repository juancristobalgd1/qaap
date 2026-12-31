// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
let disableJSDOM = enableJSDOM();

import { expect } from 'chai';
import { KeybindingRegistry, KeybindingScope } from '@theia/core/lib/browser';
import { QuickFileOpenService, quickFileOpen } from './quick-file-open.js';

disableJSDOM();

class TestQuickFileOpenService extends QuickFileOpenService {

    resolveKeyCommand(): string | undefined {
        return this.getKeyCommand();
    }

    setKeybindingRegistry(registry: Pick<KeybindingRegistry, 'getKeybindingsForCommand' | 'acceleratorFor'>): void {
        (this as unknown as { keybindingRegistry: Pick<KeybindingRegistry, 'getKeybindingsForCommand' | 'acceleratorFor'> }).keybindingRegistry = registry;
    }
}

describe('QuickFileOpenService', () => {

    before(() => { disableJSDOM = enableJSDOM(); });
    after(() => disableJSDOM());

    it('does not resolve an undefined binding during bootstrap', () => {
        const service = new TestQuickFileOpenService();
        let acceleratorCalls = 0;
        service.setKeybindingRegistry({
            getKeybindingsForCommand: () => [],
            acceleratorFor: () => {
                acceleratorCalls++;
                return [];
            },
        });

        expect(service.resolveKeyCommand()).to.equal(undefined);
        expect(acceleratorCalls).to.equal(0);
    });

    it('formats the first registered binding', () => {
        const service = new TestQuickFileOpenService();
        service.setKeybindingRegistry({
            getKeybindingsForCommand: command => command === quickFileOpen.id
                ? [{ command, keybinding: 'ctrlcmd+p', scope: KeybindingScope.DEFAULT }]
                : [],
            acceleratorFor: () => ['⌘P'],
        });

        expect(service.resolveKeyCommand()).to.equal('⌘P');
    });
});
