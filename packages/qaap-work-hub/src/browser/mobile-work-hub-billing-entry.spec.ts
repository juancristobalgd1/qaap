// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { openWorkHubBillingSheetExtracted } from './mobile-one-column-shell-contribution-timeline';
import { parseWorkHubSettingsSectionQuery, workHubSettingsSectionQuery } from '../common/qaap-work-hub-surface-redirects';

disableImportJSDOM();

describe('Billing entries open Settings > Billing', () => {

    useSuiteJSDOM();

    /** Records every Settings query; a stand-in for the Work Hub Settings sheet, which is tested on its own. */
    function settingsRecorder(): { shown: Array<string | undefined>; sheet: { show(query?: string): Promise<void> } } {
        const shown: Array<string | undefined> = [];
        return {
            shown,
            sheet: { show: async (query?: string): Promise<void> => { shown.push(query); } },
        };
    }

    afterEach(() => document.body.replaceChildren());

    it('the Billing entry asks Settings for the plan-usage section, never the legacy sheet', async () => {
        const { shown, sheet } = settingsRecorder();
        const ctx = { workHubPreferencesSheet: sheet, toDispose: [] };
        await openWorkHubBillingSheetExtracted(ctx as never);
        expect(shown).to.deep.equal(['section:plan-usage']);
        expect(parseWorkHubSettingsSectionQuery(shown[0])).to.equal('plan-usage');
        expect((ctx as { workHubBillingSheet?: unknown }).workHubBillingSheet).to.equal(undefined);
        expect(document.querySelector('.theia-mobile-work-hub-billing-intro')).to.equal(null);
        expect(document.querySelector('.theia-mobile-work-hub-billing-plan-slider')).to.equal(null);
    });

    it('Billing while Settings is open in General switches the same sheet to Billing', async () => {
        const { shown, sheet } = settingsRecorder();
        const ctx = { workHubPreferencesSheet: sheet, toDispose: [] };
        await openWorkHubBillingSheetExtracted(ctx as never);
        // Settings already open in General: the entry asks for Billing on the same sheet, no second sheet.
        await (ctx as { workHubPreferencesSheet: { show(query?: string): Promise<void> } }).workHubPreferencesSheet.show(workHubSettingsSectionQuery('general'));
        await openWorkHubBillingSheetExtracted(ctx as never);
        expect(shown).to.deep.equal(['section:plan-usage', 'section:general', 'section:plan-usage']);
        expect(ctx.toDispose).to.deep.equal([]);
    });

    it('after checkout it shows the payment confirmation with the plan name', async () => {
        const { shown, sheet } = settingsRecorder();
        await openWorkHubBillingSheetExtracted({ workHubPreferencesSheet: sheet, toDispose: [] } as never, { afterCheckout: true, planId: 'pro' });
        expect(shown).to.deep.equal(['section:plan-usage']);
        expect(document.body.textContent).to.contain('Payment confirmed. You are on Pro.');
    });

    it('the chat view docked in the IDE opens the same Settings section', async () => {
        const shown: Array<string | undefined> = [];
        const fakeChatView = {
            openWorkHubPreferencesSheet: async (query?: string): Promise<void> => { shown.push(query); },
        };
        const { QaapWorkHubChatViewWidget } = await import('./qaap-work-hub-chat-view-widget.js');
        await (QaapWorkHubChatViewWidget.prototype as unknown as { openWorkHubBillingSheet(): Promise<void> })
            .openWorkHubBillingSheet.call(fakeChatView);
        expect(shown).to.deep.equal([workHubSettingsSectionQuery('plan-usage')]);
    });
});
