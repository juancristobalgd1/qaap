// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
FrontendApplicationConfigProvider.set({});

import { expect } from 'chai';
import { AIFirstPerspectiveContribution } from '@theia/ai-ide/lib/browser/ai-first-perspective-contribution';
import { AISessionsViewContribution } from '@theia/ai-ide/lib/browser/ai-sessions-view-contribution';
import { PerspectiveContribution } from '@theia/core/lib/browser/perspective-service';
import { TabBarToolbarContribution } from '@theia/core/lib/browser/shell/tab-bar-toolbar';
import { CommandContribution, MenuContribution } from '@theia/core/lib/common';
import { ContributionFilterRegistryImpl } from '@theia/core/lib/common/contribution-filter';
import { QaapHiddenAiIdeViewsFilter } from './qaap-hidden-ai-ide-views-filter';

disableJSDOM();

describe('QaapHiddenAiIdeViewsFilter', () => {

    it('filters out the upstream AI First perspective and AI Sessions view across contribution points', () => {
        const registry = new ContributionFilterRegistryImpl([new QaapHiddenAiIdeViewsFilter()]);
        const perspective = Object.create(AIFirstPerspectiveContribution.prototype) as AIFirstPerspectiveContribution;
        const sessions = Object.create(AISessionsViewContribution.prototype) as AISessionsViewContribution;
        const other = { keep: true };

        expect(registry.applyFilters([perspective, other], PerspectiveContribution)).to.deep.equal([other]);
        expect(registry.applyFilters([sessions, other], CommandContribution)).to.deep.equal([other]);
        expect(registry.applyFilters([sessions, other], MenuContribution)).to.deep.equal([other]);
        expect(registry.applyFilters([sessions, other], TabBarToolbarContribution)).to.deep.equal([other]);
    });
});
