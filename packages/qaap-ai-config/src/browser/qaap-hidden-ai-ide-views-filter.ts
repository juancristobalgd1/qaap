// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { AIFirstPerspectiveContribution } from '@theia/ai-ide/lib/browser/ai-first-perspective-contribution';
import { AISessionsViewContribution } from '@theia/ai-ide/lib/browser/ai-sessions-view-contribution';
import { ContributionFilterRegistry, FilterContribution } from '@theia/core/lib/common/contribution-filter';
import { injectable } from '@theia/core/shared/inversify';

/**
 * Upstream `@theia/ai-ide` registers an "AI First" perspective and a standalone "AI Sessions"
 * view. Qaap owns its Work Hub / IDE layout and session management, so both upstream contributions
 * are filtered out across all contribution points.
 */
@injectable()
export class QaapHiddenAiIdeViewsFilter implements FilterContribution {

    registerContributionFilters(registry: ContributionFilterRegistry): void {
        registry.addFilters('*', [contribution => !this.isHiddenUpstreamAiView(contribution)]);
    }

    protected isHiddenUpstreamAiView(contribution: Object): boolean {
        return contribution instanceof AIFirstPerspectiveContribution
            || contribution instanceof AISessionsViewContribution;
    }
}
