// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as sinon from 'sinon';
import { QaapPluginsAvailability } from './qaap-plugins-availability';
import type { QaapPluginsClient } from './qaap-plugins-client';

describe('QaapPluginsAvailability', () => {

    function createAvailability(probe: () => Promise<boolean>): { availability: QaapPluginsAvailability; probeAvailable: sinon.SinonStub } {
        const availability = new QaapPluginsAvailability();
        const probeAvailable = sinon.stub().callsFake(probe);
        (availability as unknown as { client: Pick<QaapPluginsClient, 'probeAvailable'> }).client = { probeAvailable };
        return { availability, probeAvailable };
    }

    it('is unavailable until the probe answers, then reports the answer once', async () => {
        const { availability, probeAvailable } = createAvailability(async () => true);
        const changes: boolean[] = [];
        availability.onDidChange(value => changes.push(value));

        expect(availability.isAvailable()).to.be.false;
        expect(await availability.probe()).to.be.true;
        expect(availability.isAvailable()).to.be.true;
        expect(changes).to.deep.equal([true]);
        expect(probeAvailable.callCount).to.equal(1);
    });

    it('shares one probe between concurrent and later callers', async () => {
        const { availability, probeAvailable } = createAvailability(async () => false);
        const [first, second] = await Promise.all([availability.probe(), availability.ready]);
        expect(first).to.be.false;
        expect(second).to.be.false;
        await availability.probe();
        expect(probeAvailable.callCount).to.equal(1);
        expect(availability.isAvailable()).to.be.false;
    });

    it('fires no change when the answer is the same as before', async () => {
        const { availability } = createAvailability(async () => false);
        const changes: boolean[] = [];
        availability.onDidChange(value => changes.push(value));
        await availability.probe();
        expect(changes).to.be.empty;
    });
});
