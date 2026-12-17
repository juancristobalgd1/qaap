// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { QAAP_DIVE_PLUGIN_ID } from '@theia/qaap-plugins/lib/common/qaap-browser-plugin';
import { QaapBuiltinBrowserDriver } from './qaap-builtin-browser-driver';

/**
 * **QaaqDive** (`qaaqdive@qaaq-builtin`): instant, zero-turn browser driver plugin for Qaaq's
 * integrated Preview browser.
 *
 * Extends {@link QaapBuiltinBrowserDriver} — reusing Qaaq's native animated cursor, live Electron
 * `WebContentsView` / same-origin web iframe execution, and headless Playwright fallback — while
 * unlocking the `preview_flow` tool (`preview-dive` toolset) so any harness (Claude Code, Codex,
 * OpenCode, Gemini, Cursor, Copilot, Grok, Pi) executes entire multi-step UI journeys in a single
 * call with zero LLM round-trips between steps and semantic label/text targeting.
 */
@injectable()
export class QaapDiveBrowserDriver extends QaapBuiltinBrowserDriver {

    override readonly id: string = 'qaaqdive';
    override readonly pluginId: string = QAAP_DIVE_PLUGIN_ID;
    override readonly defaultEnabled: boolean = false;
    override readonly priority: number = 100;
    override readonly supportsFlow: boolean = true;
}
