// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { Emitter } from '@theia/core/lib/common/event';
import { QaapAddProjectActionRegistry } from '@theia/qaap-shared-core/lib/browser/qaap-add-project-actions';
import { expect } from 'chai';
import { QAAP_REMOTE_SSH_ENABLED_PREFERENCE, QaapRemoteSshPreferenceSchema } from '../common/qaap-remote-ssh-preferences';
import { QAAP_OPEN_SSH_FOLDER_ACTION_ID, QAAP_OPEN_SSH_SERVER_ACTION_ID, QaapRemoteAddProjectContribution } from './qaap-remote-add-project-contribution';

disableImportJSDOM();

describe('qaap remote add-project contribution', () => {

    let enabled: boolean;
    let preferenceEmitter: Emitter<{ preferenceName: string }>;
    let registry: QaapAddProjectActionRegistry;
    let picked: number;
    let folderOpened: number;

    function createContribution(remoteWindow = false): QaapRemoteAddProjectContribution {
        enabled = true;
        picked = 0;
        folderOpened = 0;
        preferenceEmitter = new Emitter();
        registry = new QaapAddProjectActionRegistry();
        const contribution = new QaapRemoteAddProjectContribution();
        Object.assign(contribution, {
            registry,
            preferenceService: {
                get: (name: string, fallback: boolean) => name === QAAP_REMOTE_SSH_ENABLED_PREFERENCE ? enabled : fallback,
                onPreferenceChanged: preferenceEmitter.event
            },
            picker: { pick: async () => { picked++; } },
            openFolderService: { openFolder: async () => { folderOpened++; return true; } },
            remoteWindow
        });
        return contribution;
    }

    it('declares the preference on by default', () => {
        expect(QaapRemoteSshPreferenceSchema.properties[QAAP_REMOTE_SSH_ENABLED_PREFERENCE].default).to.equal(true);
    });

    it('registers "Open SSH server…" with the remote icon, and running it opens the picker', async () => {
        const contribution = createContribution();
        contribution.onStart();
        const actions = registry.getActions();
        expect(actions.map(action => action.id)).to.deep.equal([QAAP_OPEN_SSH_SERVER_ACTION_ID]);
        expect(actions[0].label).to.equal('Open SSH server…');
        expect(actions[0].iconClass).to.equal('codicon-remote');
        await actions[0].run();
        expect(picked).to.equal(1);
        contribution.onStop();
    });

    it('registers nothing when the preference is off, and follows it while running', () => {
        const contribution = createContribution();
        enabled = false;
        contribution.onStart();
        expect(registry.getActions()).to.deep.equal([]);

        enabled = true;
        preferenceEmitter.fire({ preferenceName: QAAP_REMOTE_SSH_ENABLED_PREFERENCE });
        expect(registry.getActions()).to.have.length(1);

        preferenceEmitter.fire({ preferenceName: QAAP_REMOTE_SSH_ENABLED_PREFERENCE });
        expect(registry.getActions(), 'a repeated enable does not duplicate').to.have.length(1);

        enabled = false;
        preferenceEmitter.fire({ preferenceName: QAAP_REMOTE_SSH_ENABLED_PREFERENCE });
        expect(registry.getActions()).to.deep.equal([]);
        contribution.onStop();
    });

    it('unregisters on stop', () => {
        const contribution = createContribution();
        contribution.onStart();
        contribution.onStop();
        expect(registry.getActions()).to.deep.equal([]);
    });

    describe('in the window of an SSH server', () => {

        it('offers "Open folder…" and not "Open SSH server…"', async () => {
            const contribution = createContribution(true);
            contribution.onStart();
            const actions = registry.getActions();
            expect(actions.map(action => action.id)).to.deep.equal([QAAP_OPEN_SSH_FOLDER_ACTION_ID]);
            expect(actions[0].label).to.equal('Open folder…');
            expect(actions[0].iconClass).to.equal('codicon-folder-opened');
            await actions[0].run();
            expect(folderOpened).to.equal(1);
            expect(picked).to.equal(0);
            contribution.onStop();
        });

        it('keeps "Open folder…" when the SSH preference is off', () => {
            const contribution = createContribution(true);
            enabled = false;
            contribution.onStart();
            expect(registry.getActions().map(action => action.id)).to.deep.equal([QAAP_OPEN_SSH_FOLDER_ACTION_ID]);
            contribution.onStop();
        });

        it('lists "Open folder…" before the other extra entries', () => {
            const contribution = createContribution(true);
            registry.register({ id: 'other', label: 'Other', iconClass: 'codicon-x', run: () => undefined });
            contribution.onStart();
            expect(registry.getActions().map(action => action.id)).to.deep.equal([QAAP_OPEN_SSH_FOLDER_ACTION_ID, 'other']);
            contribution.onStop();
        });

        it('does not change the local window, which has no "Open folder…"', () => {
            const contribution = createContribution(false);
            contribution.onStart();
            expect(registry.getActions().map(action => action.id)).to.deep.equal([QAAP_OPEN_SSH_SERVER_ACTION_ID]);
            contribution.onStop();
        });
    });
});
