// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { FilterContribution, ContributionFilterRegistry } from '@theia/core/lib/common/contribution-filter';
import { PreferenceContribution } from '@theia/core/lib/common/preferences';
import { aiConfigurationOpenPlaceholderSchema, HideAiPreferencesContribution } from '@theia/ai-core/lib/browser/hide-ai-preferences-contribution';
import { injectable } from '@theia/core/shared/inversify';

/**
 * Theia 1.75 hides every `ai-features.*` preference from Settings and points to its AI Configuration view.
 * In Qaap, Settings is the AI configuration surface and that view is never opened, so both the hiding and
 * the placeholder that links to the view are filtered out.
 */
@injectable()
export class QaapVisibleAiPreferencesFilter implements FilterContribution {

    registerContributionFilters(registry: ContributionFilterRegistry): void {
        registry.addFilters([PreferenceContribution], [contribution => !this.hidesAiPreferences(contribution)]);
    }

    protected hidesAiPreferences(contribution: Object): boolean {
        return contribution instanceof HideAiPreferencesContribution
            || (contribution as PreferenceContribution).schema === aiConfigurationOpenPlaceholderSchema;
    }
}
