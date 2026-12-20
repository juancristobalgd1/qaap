// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { isBasicWasmSupported } from '@theia/core/lib/browser';
import { inject, injectable } from '@theia/core/shared/inversify';
import { MonacoTextmateService } from '@theia/monaco/lib/browser/textmate/monaco-textmate-service';
import { MonacoThemeRegistry } from '@theia/monaco/lib/browser/textmate/monaco-theme-registry';
import { QaapCodeThemeService } from './qaap-code-theme-service';

/**
 * Applies the "Code theme" setting to every Monaco editor: with a non-default code theme the TextMate registry and
 * Monaco are switched to the derived theme (workbench colors + code theme token rules) instead of the workbench's
 * own editor theme. With `default` this behaves exactly like the upstream service.
 */
@injectable()
export class QaapMonacoTextmateService extends MonacoTextmateService {

    @inject(QaapCodeThemeService) protected readonly codeTheme: QaapCodeThemeService;

    protected derivedEditorTheme: string | undefined;

    override initialize(): void {
        super.initialize();
        if (!isBasicWasmSupported) {
            return;
        }
        // The derived theme depends on the selection only; workbench theme changes go through updateTheme().
        this.codeTheme.onDidChange(() => this.updateTheme());
    }

    protected override updateTheme(): void {
        this.derivedEditorTheme = this.codeTheme.prepareMonacoTheme();
        super.updateTheme();
        this.keepWorkbenchEditorThemeClass();
    }

    protected override get currentEditorTheme(): string {
        return this.derivedEditorTheme ?? super.currentEditorTheme;
    }

    /** Body classes of the workbench editor theme (e.g. `light-theia`) stay set while the derived Monaco theme is active. */
    protected keepWorkbenchEditorThemeClass(): void {
        if (!this.derivedEditorTheme) {
            return;
        }
        const workbenchTheme = this.themeService.getCurrentTheme().editorTheme || MonacoThemeRegistry.DARK_DEFAULT_THEME;
        document.body.classList.add(workbenchTheme);
        this.toDisposeOnUpdateTheme.push({ dispose: () => document.body.classList.remove(workbenchTheme) });
    }
}
