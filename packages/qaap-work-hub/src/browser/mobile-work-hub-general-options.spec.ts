// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { resolveWorkHubDesktopGeneralRows } from './mobile-work-hub-general-options';

const snapshot = { caffeinateWhileAgentsRunning: false, restartAutomaticallyOnUpdate: true, canInstallUpdatesInPlace: true };

describe('resolveWorkHubDesktopGeneralRows', () => {
    it('hides the desktop rows on the web and when the main process does not answer', () => {
        expect(resolveWorkHubDesktopGeneralRows(false, snapshot)).to.equal(undefined);
        expect(resolveWorkHubDesktopGeneralRows(true, undefined)).to.equal(undefined);
    });

    it('shows both rows with the stored values on desktop', () => {
        expect(resolveWorkHubDesktopGeneralRows(true, snapshot)).to.deep.equal({
            caffeinate: { checked: false },
            restartOnUpdate: { checked: true, disabled: false },
        });
    });

    it('dims "restart on update" when this build cannot install updates in place', () => {
        const rows = resolveWorkHubDesktopGeneralRows(true, { ...snapshot, canInstallUpdatesInPlace: false });
        expect(rows?.restartOnUpdate.disabled).to.equal(true);
        expect(rows?.restartOnUpdate.checked).to.equal(true);
    });
});
