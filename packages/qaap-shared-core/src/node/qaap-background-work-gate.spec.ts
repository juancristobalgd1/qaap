// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QaapBackendLifecycle } from './qaap-backend-lifecycle';
import { QaapBackgroundWorkGate } from './qaap-background-work-gate';

describe('QaapBackgroundWorkGate', () => {

    let savedInfo: typeof console.info;
    beforeEach(() => {
        savedInfo = console.info;
        console.info = (): void => undefined;
    });
    afterEach(() => {
        console.info = savedInfo;
    });

    function gateWith(lifecycle: QaapBackendLifecycle | undefined): QaapBackgroundWorkGate {
        const gate = new QaapBackgroundWorkGate();
        Object.assign(gate, { lifecycle });
        return gate;
    }

    it('allows new work in normal operation, with or without a lifecycle', () => {
        expect(gateWith(undefined).shouldStartNewWork()).to.equal(true);
        const lifecycle = new QaapBackendLifecycle();
        expect(gateWith(lifecycle).shouldStartNewWork()).to.equal(true);
    });

    it('refuses new work while the deploy drain is active and allows it again afterwards', () => {
        const gate = gateWith(new QaapBackendLifecycle());
        gate.setDeployDraining(true);
        expect(gate.shouldStartNewWork()).to.equal(false);
        expect(gate.isWindingDown()).to.equal(true);
        gate.setDeployDraining(false);
        expect(gate.shouldStartNewWork()).to.equal(true);
    });

    it('refuses new work once the lifecycle is stopping', () => {
        const lifecycle = new QaapBackendLifecycle();
        const gate = gateWith(lifecycle);
        lifecycle.onStop();
        expect(gate.shouldStartNewWork()).to.equal(false);
        expect(gate.isWindingDown()).to.equal(true);
    });

    it('fires onDidResume only when a drain ends on a backend that keeps serving', () => {
        const lifecycle = new QaapBackendLifecycle();
        const gate = gateWith(lifecycle);
        let resumed = 0;
        gate.onDidResume(() => resumed++);
        gate.setDeployDraining(true);
        gate.setDeployDraining(true);
        expect(resumed).to.equal(0);
        gate.setDeployDraining(false);
        expect(resumed).to.equal(1);
        gate.setDeployDraining(true);
        lifecycle.onStop();
        gate.setDeployDraining(false);
        expect(resumed).to.equal(1);
    });
});
