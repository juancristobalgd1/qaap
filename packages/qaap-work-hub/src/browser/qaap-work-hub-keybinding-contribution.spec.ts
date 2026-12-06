// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { Keybinding, KeybindingRegistry } from '@theia/core/lib/browser/keybinding';
import {
    QAAP_WORK_HUB_DEFAULT_KEYBINDINGS,
    QAAP_WORK_HUB_SURFACE_KEYBINDING_CONTEXT,
    QAAP_WORK_HUB_UNIFIED_PALETTE_COMMAND_IDS,
} from '../common/qaap-work-hub-command-palette';
import {
    QAAP_WORK_HUB_VISIBLE_BODY_CLASS,
    QaapWorkHubKeybindingContribution,
    QaapWorkHubSurfaceKeybindingContext,
} from './qaap-work-hub-keybinding-contribution';

disableImportJSDOM();

describe('QaapWorkHubKeybindingContribution', () => {
    let disableJSDOM: (() => void) | undefined;
    before(() => { disableJSDOM = enableJSDOM(); });
    after(() => disableJSDOM?.());

    it('registers every default Work Hub keybinding, scoped to the Work Hub surface', () => {
        const registered: Keybinding[] = [];
        new QaapWorkHubKeybindingContribution().registerKeybindings({
            registerKeybinding: (binding: Keybinding) => { registered.push(binding); },
        } as unknown as KeybindingRegistry);
        expect(registered.map(binding => binding.command)).to.deep.equal(QAAP_WORK_HUB_DEFAULT_KEYBINDINGS.map(entry => entry.command));
        expect(registered.every(binding => binding.context === QAAP_WORK_HUB_SURFACE_KEYBINDING_CONTEXT)).to.equal(true);
        // No two commands share a key, and every bound command is listed in the search dialog's Commands tab.
        expect(new Set(registered.map(binding => binding.keybinding)).size).to.equal(registered.length);
        for (const binding of registered) {
            expect(QAAP_WORK_HUB_UNIFIED_PALETTE_COMMAND_IDS).to.include(binding.command);
        }
        // Browser-reserved keys stay with the browser.
        for (const reserved of ['ctrlcmd+n', 'ctrlcmd+t', 'ctrlcmd+w', 'ctrlcmd+shift+t', 'ctrlcmd+shift+n']) {
            expect(registered.map(binding => binding.keybinding)).to.not.include(reserved);
        }
    });

    it('is enabled only while the Work Hub surface is on screen', () => {
        const context = new QaapWorkHubSurfaceKeybindingContext();
        document.body.classList.remove(QAAP_WORK_HUB_VISIBLE_BODY_CLASS);
        expect(context.isEnabled()).to.equal(false);
        document.body.classList.add(QAAP_WORK_HUB_VISIBLE_BODY_CLASS);
        expect(context.isEnabled()).to.equal(true);
        document.body.classList.remove(QAAP_WORK_HUB_VISIBLE_BODY_CLASS);
    });
});
