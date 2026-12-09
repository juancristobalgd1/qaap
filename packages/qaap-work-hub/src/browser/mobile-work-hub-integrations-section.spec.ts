// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapLinearIntegrationStatus, QaapLinearWorkspaceDto } from '@theia/qaap-shared-core/lib/common/qaap-linear-integration-client';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileWorkHubIntegrationsSection } from './mobile-work-hub-integrations-section';

disableImportJSDOM();

const flush = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

const workspace = (extra: Partial<QaapLinearWorkspaceDto> = {}): QaapLinearWorkspaceDto => ({
    workspaceId: 'ws-1', name: 'Acme', installedByMe: true, broken: false, linkedAs: 'Ana', mappings: [], ...extra,
});

describe('MobileWorkHubIntegrationsSection', () => {

    useSuiteJSDOM();

    const createSection = (status: QaapLinearIntegrationStatus): MobileWorkHubIntegrationsSection => new MobileWorkHubIntegrationsSection({
        client: {
            async status(): Promise<QaapLinearIntegrationStatus> {
                return status;
            },
            async start(): Promise<string> {
                return 'https://linear.example/authorize';
            },
            async unlink(): Promise<void> { /* not exercised here */ },
            async uninstall(): Promise<void> { /* not exercised here */ },
            async scopes(): Promise<{ teams: { id: string; name: string; key: string }[]; projects: { id: string; name: string }[] }> {
                return { teams: [], projects: [] };
            },
            async setMapping(): Promise<void> { /* not exercised here */ },
            async removeMapping(): Promise<void> { /* not exercised here */ },
        },
    });

    it('stays hidden when the server has Linear tasks off', async () => {
        const section = createSection({ available: false });
        await section.show();
        await flush();
        expect(section.node.hidden).to.equal(true);
    });

    it('shows only the setup note when Linear is not configured', async () => {
        const section = createSection({ available: true, configured: false });
        await section.show();
        await flush();
        expect(section.node.hidden).to.equal(false);
        expect(section.node.textContent).to.contain('Linear is not set up on this server yet.');
        expect(section.node.querySelector('[data-action="install"]')).to.equal(null);
        expect(section.node.querySelector('.qaap-integrations-row')).to.equal(null);
    });

    it('lists a linked workspace with its default repository and the install and link actions', async () => {
        const section = createSection({
            available: true,
            configured: true,
            workspaces: [workspace({
                mappings: [{ scopeKind: 'team', scopeId: 't-1', scopeName: 'Core', repository: 'acme/app', setByLogin: 'ana' }],
            })],
        });
        await section.show();
        await flush();
        expect(section.node.querySelector('[data-action="install"]')).to.not.equal(null);
        expect(section.node.querySelector('[data-action="link"]')).to.not.equal(null);
        const row = section.node.querySelector<HTMLElement>('.qaap-integrations-row');
        expect(row?.textContent).to.contain('Linked as Ana');
        expect(row?.querySelector('[data-action="unlink"]')).to.not.equal(null);
        expect(row?.querySelector('[data-action="uninstall"]')).to.not.equal(null);
        expect(row?.querySelector('.qaap-integrations-mapping-label')?.textContent).to.equal('Team Core → acme/app');
    });

    it('explains a broken installation and hides the remove action from members who did not install it', async () => {
        const section = createSection({
            available: true,
            configured: true,
            workspaces: [workspace({ linkedAs: undefined, installedByMe: false, broken: true })],
        });
        await section.show();
        await flush();
        const row = section.node.querySelector<HTMLElement>('.qaap-integrations-row');
        expect(row?.dataset.broken).to.equal('true');
        expect(row?.textContent).to.contain('The connection stopped working: an admin has to install Qaaq again.');
        expect(row?.textContent).to.contain('Not linked');
        expect(row?.querySelector('[data-action="uninstall"]')).to.equal(null);
        expect(row?.querySelector('[data-action="unlink"]')).to.equal(null);
    });
});
