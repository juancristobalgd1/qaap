// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// The contribution touches the DOM when started; the jsdom is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { Container } from '@theia/core/shared/inversify';
import { CommandRegistry } from '@theia/core/lib/common/command';
import { QaapPluginsAvailability } from '@theia/qaap-plugins/lib/browser/qaap-plugins-availability';
import { QaapPluginsMarketplaceEntryContribution } from './qaap-plugins-marketplace-entry-contribution';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('QaapPluginsMarketplaceEntryContribution', () => {
    useSuiteJSDOM();

    const commands = {
        isEnabled: () => false,
        executeCommand: async () => undefined,
    } as unknown as CommandRegistry;

    /** The sessions sidebar Plugins entry, as the mobile Work Hub renders it. */
    function addPluginsEntry(): HTMLElement {
        const entry = document.createElement('div');
        entry.className = 'theia-mobile-work-hub-sessions-sidebar-nav-item theia-mod-plugins';
        document.body.append(entry);
        return entry;
    }

    afterEach(() => {
        document.body.replaceChildren();
    });

    it('starts and keeps the Plugins entry hidden when QaapPluginsAvailability is not bound', () => {
        const container = new Container();
        container.bind(CommandRegistry).toConstantValue(commands);
        container.bind(QaapPluginsMarketplaceEntryContribution).toSelf().inSingletonScope();
        const contribution = container.get(QaapPluginsMarketplaceEntryContribution);
        const entry = addPluginsEntry();

        expect(() => contribution.onStart()).to.not.throw();
        expect(entry.hidden).to.equal(true);
    });

    it('shows the Plugins entry when the bound availability reports the plugin API', () => {
        const availability = {
            isAvailable: () => true,
            onDidChange: () => ({ dispose: () => undefined }),
        } as unknown as QaapPluginsAvailability;
        const container = new Container();
        container.bind(CommandRegistry).toConstantValue(commands);
        container.bind(QaapPluginsAvailability).toConstantValue(availability);
        container.bind(QaapPluginsMarketplaceEntryContribution).toSelf().inSingletonScope();
        const contribution = container.get(QaapPluginsMarketplaceEntryContribution);
        const entry = addPluginsEntry();

        contribution.onStart();
        expect(entry.hidden).to.equal(false);
    });
});
