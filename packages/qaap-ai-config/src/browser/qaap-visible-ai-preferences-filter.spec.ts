// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
FrontendApplicationConfigProvider.set({});

import { expect } from 'chai';
import { ContributionFilterRegistryImpl } from '@theia/core/lib/common/contribution-filter';
import { PreferenceContribution } from '@theia/core/lib/common/preferences';
import { aiConfigurationOpenPlaceholderSchema, HideAiPreferencesContribution } from '@theia/ai-core/lib/browser/hide-ai-preferences-contribution';
import { QaapVisibleAiPreferencesFilter } from './qaap-visible-ai-preferences-filter';

disableJSDOM();

describe('QaapVisibleAiPreferencesFilter', () => {

    it('keeps AI preferences in Settings: drops only the hiding pass and its placeholder', () => {
        const registry = new ContributionFilterRegistryImpl([new QaapVisibleAiPreferencesFilter()]);
        const other: PreferenceContribution = { schema: { properties: { 'ai-features.harness.x': { type: 'string' } } } };
        const all = [new HideAiPreferencesContribution(), { schema: aiConfigurationOpenPlaceholderSchema }, other];
        expect(registry.applyFilters<PreferenceContribution>(all, PreferenceContribution)).to.deep.equal([other]);
    });
});
