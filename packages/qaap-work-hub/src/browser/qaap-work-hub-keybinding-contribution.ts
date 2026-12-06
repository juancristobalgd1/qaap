// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { KeybindingContext, KeybindingContribution, KeybindingRegistry } from '@theia/core/lib/browser/keybinding';
import { peekPreferDesktopIde } from '@theia/qaap-shared-core/lib/browser/mobile-projects-open';
import {
    QAAP_WORK_HUB_DEFAULT_KEYBINDINGS,
    QAAP_WORK_HUB_SURFACE_KEYBINDING_CONTEXT,
} from '../common/qaap-work-hub-command-palette';

/** Body class set while the Work Hub surface is on screen (`qaap-has-state-classes.ts`). */
export const QAAP_WORK_HUB_VISIBLE_BODY_CLASS = 'theia-mobile-mod-has-work-hub-visible';

/**
 * Default keybindings of the Work Hub commands (new task, search, tabs, sidebars, settings…). They are ordinary Theia
 * keybindings, so Settings > Keybindings lists them under "Work Hub" and the user can rebind them; they apply only
 * while the Work Hub surface is on screen, so the IDE keeps its own bindings for the same keys.
 */
@injectable()
export class QaapWorkHubKeybindingContribution implements KeybindingContribution {

    registerKeybindings(keybindings: KeybindingRegistry): void {
        for (const { command, keybinding } of QAAP_WORK_HUB_DEFAULT_KEYBINDINGS) {
            keybindings.registerKeybinding({ command, keybinding, context: QAAP_WORK_HUB_SURFACE_KEYBINDING_CONTEXT });
        }
    }
}

/** Enabled while the Work Hub surface is on screen, not the classic IDE. */
@injectable()
export class QaapWorkHubSurfaceKeybindingContext implements KeybindingContext {
    readonly id = QAAP_WORK_HUB_SURFACE_KEYBINDING_CONTEXT;

    isEnabled(): boolean {
        return !peekPreferDesktopIde() && document.body.classList.contains(QAAP_WORK_HUB_VISIBLE_BODY_CLASS);
    }
}
