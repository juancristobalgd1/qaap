// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_FRONTEND_CONNECTION_RELEASE_API_PATH } from '../common/qaap-cloud-api-types';
import {
    QaapFrontendConnectionReleaseContribution,
    type QaapFrontendConnectionReleaseWindow,
} from './qaap-frontend-connection-release-contribution';

describe('QaapFrontendConnectionReleaseContribution', () => {
    const FRONTEND_ID = '3f2b8c1e-9d4a-4b7e-8c21-5a6f0e9d1b23';

    function setup(withBeacon = true): {
        hide(persisted: boolean): void;
        beacons: Array<{ url: string; data: unknown }>;
        contribution: QaapFrontendConnectionReleaseContribution;
        listeners: () => number;
    } {
        const beacons: Array<{ url: string; data: unknown }> = [];
        const listeners = new Set<(event: { readonly persisted?: boolean }) => void>();
        const target: QaapFrontendConnectionReleaseWindow = {
            addEventListener: (_type, listener) => listeners.add(listener),
            removeEventListener: (_type, listener) => listeners.delete(listener),
            navigator: withBeacon ? { sendBeacon: (url: string, data?: unknown) => { beacons.push({ url, data }); return true; } } : {},
        };
        const contribution = new QaapFrontendConnectionReleaseContribution();
        Object.assign(contribution, { frontendIdProvider: { getId: () => FRONTEND_ID } });
        contribution.listen(target);
        return {
            hide: persisted => listeners.forEach(listener => listener({ persisted })),
            beacons,
            contribution,
            listeners: () => listeners.size,
        };
    }

    it('sends the page\'s frontend id as a same-origin JSON beacon when the page is unloaded', async () => {
        const { hide, beacons } = setup();
        hide(false);
        expect(beacons).to.have.length(1);
        expect(beacons[0].url).to.equal(QAAP_FRONTEND_CONNECTION_RELEASE_API_PATH);
        const body = beacons[0].data as Blob;
        expect(body.type).to.equal('application/json');
        expect(JSON.parse(await body.text())).to.deep.equal({ frontendId: FRONTEND_ID });
    });

    it('sends nothing for a page kept in the back/forward cache (it may come back with the same id)', () => {
        const { hide, beacons } = setup();
        hide(true);
        expect(beacons).to.deep.equal([]);
    });

    it('does nothing without sendBeacon, and stops listening on stop', () => {
        const { hide, beacons } = setup(false);
        hide(false);
        expect(beacons).to.deep.equal([]);
        const other = setup();
        other.contribution.onStop();
        expect(other.listeners()).to.equal(0);
    });
});
