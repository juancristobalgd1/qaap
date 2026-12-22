// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { QaapRemoteControlUiState } from '@theia/qaap-shared-core/lib/common/qaap-remote-control-ui-model';
import {
    applyQaapCloudHandoffComposerReadOnly,
    describeQaapRemoteStatus,
    QAAP_CLOUD_HANDOFF_BANNER_CLASS,
    QAAP_CLOUD_HANDOFF_READONLY_CLASS,
    QAAP_CLOUD_HANDOFF_REMOTE_CLASS,
    syncQaapCloudHandoffBanner,
    type QaapRemoteStatusView,
} from './qaap-cloud-handoff-banner';

disableImportJSDOM();

function remote(control: QaapRemoteControlUiState, running = false): QaapRemoteStatusView {
    return { control, running };
}

function composerColumn(): HTMLElement {
    const column = document.createElement('div');
    column.className = 'theia-mobile-projects-sticky-composer-column';
    const input = document.createElement('textarea');
    input.className = 'theia-mobile-projects-sticky-composer-input';
    input.placeholder = 'Follow up on this task…';
    const send = document.createElement('button');
    send.className = 'theia-mobile-projects-sticky-composer-send';
    const controls = document.createElement('div');
    controls.className = 'theia-mobile-projects-sticky-composer-controls-row';
    const picker = document.createElement('button');
    picker.className = 'theia-mobile-projects-sticky-composer-agent';
    controls.append(picker);
    column.append(input, send, controls);
    document.body.append(column);
    return column;
}

describe('remote live control: composer and status line', () => {

    useSuiteJSDOM();

    beforeEach(() => {
        document.body.innerHTML = '';
    });

    describe('status text', () => {
        const computer = 'MacBook';

        it('says running on the computer while the turn runs, and on it when idle', () => {
            expect(describeQaapRemoteStatus(remote({ mode: 'live', deviceName: computer }, true))).to.equal('Running on MacBook');
            expect(describeQaapRemoteStatus(remote({ mode: 'live', deviceName: computer }, false))).to.equal('On MacBook');
        });

        it('says it waits for an answer on the computer, and where to answer', () => {
            expect(describeQaapRemoteStatus(remote({ mode: 'live', deviceName: computer, waiting: true }, true)))
                .to.equal('Waiting for an answer on MacBook. Open Qaaq there.');
        });

        it('says the computer is offline, with the last update time, and names the other modes', () => {
            expect(describeQaapRemoteStatus(remote({ mode: 'offline', deviceName: computer }))).to.equal('MacBook is offline.');
            expect(describeQaapRemoteStatus(remote({ mode: 'offline', deviceName: computer, lastUpdateAt: Date.now() })))
                .to.match(/^MacBook is offline\. Last update .+\.$/);
            expect(describeQaapRemoteStatus(remote({ mode: 'outdated', deviceName: computer })))
                .to.equal('Update Qaaq on MacBook to control this task from here.');
            expect(describeQaapRemoteStatus(remote({ mode: 'off', deviceName: computer }))).to.equal('MacBook does not accept remote control.');
            expect(describeQaapRemoteStatus(remote({ mode: 'unlinked' }))).to.equal('This computer is no longer linked.');
        });
    });

    describe('composer modes', () => {

        it('live: the input and Send stay usable, every other control is inert, and the remote class is set', () => {
            const column = composerColumn();
            applyQaapCloudHandoffComposerReadOnly(column, { phase: 'local', inFlight: false }, remote({ mode: 'live', deviceName: 'MacBook' }, true));
            const input = column.querySelector<HTMLTextAreaElement>('textarea')!;
            const send = column.querySelector<HTMLButtonElement>('button.theia-mobile-projects-sticky-composer-send')!;
            const picker = column.querySelector<HTMLButtonElement>('button.theia-mobile-projects-sticky-composer-agent')!;
            expect(input.disabled).to.equal(false);
            expect(input.placeholder).to.equal('Message MacBook…');
            expect(send.hasAttribute('inert')).to.equal(false);
            expect(picker.hasAttribute('inert')).to.equal(true);
            expect(column.classList.contains(QAAP_CLOUD_HANDOFF_REMOTE_CLASS)).to.equal(true);
            expect(column.classList.contains(QAAP_CLOUD_HANDOFF_READONLY_CLASS)).to.equal(false);
        });

        it('offline, outdated and unlinked: read-only with the status as the placeholder, text kept', () => {
            const column = composerColumn();
            const input = column.querySelector<HTMLTextAreaElement>('textarea')!;
            input.value = 'draft kept';
            applyQaapCloudHandoffComposerReadOnly(column, { phase: 'local', inFlight: false }, remote({ mode: 'offline', deviceName: 'MacBook' }));
            expect(input.disabled).to.equal(true);
            expect(input.placeholder).to.equal('MacBook is offline.');
            expect(input.value).to.equal('draft kept');
            applyQaapCloudHandoffComposerReadOnly(column, { phase: 'local', inFlight: false }, remote({ mode: 'unlinked' }));
            expect(input.placeholder).to.equal('This computer is no longer linked.');
            expect(column.classList.contains(QAAP_CLOUD_HANDOFF_READONLY_CLASS)).to.equal(true);
            expect(column.classList.contains(QAAP_CLOUD_HANDOFF_REMOTE_CLASS)).to.equal(false);
        });

        it('pending (the device list is not in yet): read-only, never a writable copy of the task', () => {
            const column = composerColumn();
            applyQaapCloudHandoffComposerReadOnly(column, { phase: 'local', inFlight: false }, undefined, true);
            const input = column.querySelector<HTMLTextAreaElement>('textarea')!;
            expect(input.disabled).to.equal(true);
            expect(column.classList.contains(QAAP_CLOUD_HANDOFF_READONLY_CLASS)).to.equal(true);
        });

        it('going back to an ordinary conversation restores the placeholder and releases what remote made inert', () => {
            const column = composerColumn();
            const input = column.querySelector<HTMLTextAreaElement>('textarea')!;
            const picker = column.querySelector<HTMLButtonElement>('button.theia-mobile-projects-sticky-composer-agent')!;
            applyQaapCloudHandoffComposerReadOnly(column, { phase: 'local', inFlight: false }, remote({ mode: 'live', deviceName: 'MacBook' }));
            applyQaapCloudHandoffComposerReadOnly(column, { phase: 'local', inFlight: false });
            expect(input.placeholder).to.equal('Follow up on this task…');
            expect(input.disabled).to.equal(false);
            expect(picker.hasAttribute('inert')).to.equal(false);
            expect(column.classList.contains(QAAP_CLOUD_HANDOFF_REMOTE_CLASS)).to.equal(false);
        });
    });

    describe('status line', () => {

        it('shows the computer state in the banner slot, with no actions, and the cloud banner stays away', () => {
            const parent = document.createElement('div');
            const anchor = document.createElement('div');
            parent.append(anchor);
            document.body.append(parent);
            const banner = syncQaapCloudHandoffBanner({
                anchor, conversationId: 'c1', state: { phase: 'local', inFlight: false },
                remote: remote({ mode: 'live', deviceName: 'MacBook' }, true),
                onBringBack: () => undefined, onRetryMove: () => undefined, onOpenWeb: () => undefined,
            });
            expect(banner?.classList.contains(QAAP_CLOUD_HANDOFF_BANNER_CLASS)).to.equal(true);
            expect(banner?.textContent).to.contain('Running on MacBook');
            expect(banner?.querySelector('button')).to.equal(null);
        });

        it('shows nothing for an ordinary local conversation', () => {
            const parent = document.createElement('div');
            const anchor = document.createElement('div');
            parent.append(anchor);
            document.body.append(parent);
            const banner = syncQaapCloudHandoffBanner({
                anchor, conversationId: 'c1', state: { phase: 'local', inFlight: false },
                onBringBack: () => undefined, onRetryMove: () => undefined, onOpenWeb: () => undefined,
            });
            expect(banner).to.equal(undefined);
        });
    });
});
