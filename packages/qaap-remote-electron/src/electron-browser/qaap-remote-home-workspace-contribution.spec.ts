// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { QAAP_REMOTE_HOME_OPENED_STORAGE_KEY, QaapRemoteHomeWorkspaceContribution } from './qaap-remote-home-workspace-contribution';

disableImportJSDOM();

describe('qaap remote home workspace contribution', () => {

    let asked: number;
    let entries: Map<string, string>;

    function createContribution(remoteWindow: boolean): QaapRemoteHomeWorkspaceContribution {
        asked = 0;
        entries = new Map();
        const contribution = new QaapRemoteHomeWorkspaceContribution();
        Object.assign(contribution, {
            remoteWindow,
            storage: { getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => { entries.set(key, value); } },
            openFolderService: { openHomeWhenNoFolder: async () => { asked++; return true; } }
        });
        return contribution;
    }

    it('opens the server home once in the window of an SSH server', async () => {
        const contribution = createContribution(true);
        expect(await contribution.openHome()).to.equal(true);
        expect(asked).to.equal(1);
        expect(entries.get(QAAP_REMOTE_HOME_OPENED_STORAGE_KEY)).to.equal('1');
    });

    it('does not ask again after the window reloaded, so a failing open cannot reload forever', async () => {
        const contribution = createContribution(true);
        entries.set(QAAP_REMOTE_HOME_OPENED_STORAGE_KEY, '1');
        expect(await contribution.openHome()).to.equal(false);
        expect(asked).to.equal(0);
    });

    it('does nothing in the local window', async () => {
        const contribution = createContribution(false);
        expect(await contribution.openHome()).to.equal(false);
        expect(asked).to.equal(0);
        expect(entries.size).to.equal(0);
    });

    it('swallows a failure of the open', async () => {
        const contribution = createContribution(true);
        Object.assign(contribution, { openFolderService: { openHomeWhenNoFolder: async () => { throw new Error('boom'); } } });
        expect(await contribution.openHome()).to.equal(false);
    });
});
