// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import type { QaapCloudHandoffService } from '@theia/qaap-shared-core/lib/browser/qaap-cloud-handoff-service';
import type { QaapRemoteControlUiState } from '@theia/qaap-shared-core/lib/common/qaap-remote-control-ui-model';
import { createComputerRowBadge, QAAP_COMPUTER_ROW_BADGE_CLASS } from './mobile-projects-cloud-handoff-menu';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('computer badge on a task row', () => {
    useSuiteJSDOM();

    /** A cloud service whose remote control state for the task is `control`. */
    function serviceWith(control: QaapRemoteControlUiState | undefined): QaapCloudHandoffService {
        return { remoteControlOf: () => control } as unknown as QaapCloudHandoffService;
    }

    const summary = { id: 'c1', handoff: { state: 'local', epoch: 2, movedToDevice: { deviceId: 'pc-1', at: 1 } } } as never;

    it('shows a computer icon titled and labelled with the computer name while it is linked', () => {
        const badge = createComputerRowBadge(serviceWith({ mode: 'live', deviceName: 'Studio Mac' } as QaapRemoteControlUiState), summary);
        expect(badge).to.not.equal(undefined);
        expect(badge!.classList.contains('codicon-device-desktop')).to.equal(true);
        expect(badge!.classList.contains(QAAP_COMPUTER_ROW_BADGE_CLASS)).to.equal(true);
        expect(badge!.title).to.equal('On Studio Mac');
        expect(badge!.getAttribute('aria-label')).to.equal('On Studio Mac');
    });

    it('also shows it while the computer is offline, so the person knows where the task is', () => {
        const badge = createComputerRowBadge(serviceWith({ mode: 'offline', deviceName: 'Studio Mac' } as QaapRemoteControlUiState), summary);
        expect(badge?.title).to.equal('On Studio Mac');
    });

    it('shows nothing for an ordinary conversation, a computer that is no longer linked, or no answer yet', () => {
        expect(createComputerRowBadge(serviceWith(undefined), summary)).to.equal(undefined);
        expect(createComputerRowBadge(serviceWith({ mode: 'unlinked' } as QaapRemoteControlUiState), summary)).to.equal(undefined);
        expect(createComputerRowBadge(undefined, summary)).to.equal(undefined);
        expect(createComputerRowBadge(serviceWith({ mode: 'live', deviceName: 'Studio Mac' } as QaapRemoteControlUiState), undefined)).to.equal(undefined);
    });
});
