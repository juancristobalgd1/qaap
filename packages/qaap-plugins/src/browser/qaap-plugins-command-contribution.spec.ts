// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// The contribution imports the page, which touches the DOM while loading; jsdom is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import * as sinon from 'sinon';
import { CommandRegistry, Command, CommandHandler } from '@theia/core/lib/common/command';
import { QAAP_PLUGINS_OPEN_MARKETPLACE_COMMAND_ID } from '../common/qaap-plugins-marketplace-command';
import { QaapPluginsCommandContribution } from './qaap-plugins-command-contribution';
import { getQaapPluginsPageController, setQaapPluginsPageController } from './qaap-plugins-page-host';

disableImportJSDOM();

describe('QaapPluginsCommandContribution', () => {

    let registered: { command: Command; handler: CommandHandler } | undefined;
    let page: { show: sinon.SinonStub; hide: sinon.SinonStub; isVisible: sinon.SinonStub };
    let available: boolean;
    let contribution: QaapPluginsCommandContribution;

    beforeEach(() => {
        registered = undefined;
        available = true;
        page = { show: sinon.stub(), hide: sinon.stub(), isVisible: sinon.stub().returns(false) };
        contribution = new QaapPluginsCommandContribution();
        const internals = contribution as unknown as Record<string, unknown>;
        internals.availability = { isAvailable: () => available };
        internals.page = page;
        const registry = {
            registerCommand: (command: Command, handler: CommandHandler) => {
                registered = { command, handler };
            },
        } as unknown as CommandRegistry;
        contribution.registerCommands(registry);
    });

    afterEach(() => {
        setQaapPluginsPageController(undefined);
    });

    it('shows the marketplace page on the browse view by default', () => {
        expect(registered?.command.id).to.equal(QAAP_PLUGINS_OPEN_MARKETPLACE_COMMAND_ID);
        registered!.handler.execute();
        expect(page.show.calledOnceWithExactly('browse', undefined)).to.be.true;
    });

    it('opens the manage view, or one plugin\'s details, from its arguments', () => {
        registered!.handler.execute({ view: 'manage' });
        expect(page.show.lastCall.args).to.deep.equal(['manage', undefined]);
        registered!.handler.execute({ pluginId: 'skill-creator@claude-plugins-official' });
        expect(page.show.lastCall.args).to.deep.equal(['browse', 'skill-creator@claude-plugins-official']);
    });

    it('is enabled only while the plugin API is available', () => {
        expect(registered!.handler.isEnabled?.()).to.be.true;
        available = false;
        expect(registered!.handler.isEnabled?.()).to.be.false;
    });

    it('registers the page as the controller other packages hide it through', () => {
        expect(getQaapPluginsPageController()).to.equal(page);
        setQaapPluginsPageController(undefined);
        expect(getQaapPluginsPageController()).to.be.undefined;
    });
});
