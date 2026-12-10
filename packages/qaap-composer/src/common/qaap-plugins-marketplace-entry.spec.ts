// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { buildStickyComposerSlashSections } from './qaap-sticky-composer-slash-menu';
import {
    getQaapPluginsMarketplaceEntry,
    isQaapPluginsMarketplaceEnabled,
    setQaapPluginsMarketplaceEntry,
} from './qaap-plugins-marketplace-entry';

describe('qaap-plugins-marketplace-entry', () => {

    afterEach(() => {
        setQaapPluginsMarketplaceEntry(undefined);
    });

    it('is disabled until an entry is registered, and follows the entry while it is registered', () => {
        expect(isQaapPluginsMarketplaceEnabled()).to.be.false;
        expect(getQaapPluginsMarketplaceEntry()).to.be.undefined;

        let enabled = false;
        const opened: Array<string | undefined> = [];
        setQaapPluginsMarketplaceEntry({ isEnabled: () => enabled, open: view => { opened.push(view); } });
        expect(isQaapPluginsMarketplaceEnabled()).to.be.false;

        enabled = true;
        expect(isQaapPluginsMarketplaceEnabled()).to.be.true;
        getQaapPluginsMarketplaceEntry()?.open('browse');
        expect(opened).to.deep.equal(['browse']);
    });

    it('swaps the static add-plugin entry for one plugins entry while the marketplace is available', () => {
        const tools = (pluginsMarketplace: boolean | undefined): string[] => {
            const sections = buildStickyComposerSlashSections({ skills: [], canFork: false, canManagePlugins: true, pluginsMarketplace });
            return sections.find(section => section.id === 'tools')!.entries.map(entry => entry.actionId ?? '');
        };

        expect(tools(undefined)).to.deep.equal(['add-plugin', 'remove-plugin']);
        expect(tools(false)).to.deep.equal(['add-plugin', 'remove-plugin']);
        expect(tools(true)).to.deep.equal(['open-plugins', 'remove-plugin']);
    });
});
