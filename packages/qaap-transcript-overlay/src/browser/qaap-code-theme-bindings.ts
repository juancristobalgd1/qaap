// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { PreferenceContribution } from '@theia/core/lib/common/preferences';
import { interfaces } from '@theia/core/shared/inversify';
import { MonacoTextmateService } from '@theia/monaco/lib/browser/textmate/monaco-textmate-service';
import { QaapCodeThemeResolver } from '../common/qaap-code-theme-resolver';
import { QaapCodeThemePreferenceContribution, QaapCodeThemeService } from './qaap-code-theme-service';
import { QaapMonacoTextmateService } from './qaap-monaco-textmate-service';

/** Binds the "Code theme" setting: preference, resolver, service, and the Monaco textmate service that applies it. */
export function bindQaapCodeTheme(bind: interfaces.Bind, rebind: interfaces.Rebind, isBound: interfaces.IsBound): void {
    bind(QaapCodeThemeResolver).toSelf().inSingletonScope();
    bind(QaapCodeThemePreferenceContribution).toSelf().inSingletonScope();
    bind(PreferenceContribution).toService(QaapCodeThemePreferenceContribution);
    bind(QaapCodeThemeService).toSelf().inSingletonScope();
    // Monaco may be absent from a trimmed bundle; the preview/selector still work, only editors stay on the workbench theme.
    if (isBound(MonacoTextmateService)) {
        rebind(MonacoTextmateService).to(QaapMonacoTextmateService).inSingletonScope();
    }
}
