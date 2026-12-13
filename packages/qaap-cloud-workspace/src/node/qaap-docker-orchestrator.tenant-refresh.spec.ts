// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type * as Dockerode from 'dockerode';
import {
    QaapDockerOrchestrator,
    type QaapTenantBackendEnsureOptions,
    type QaapTenantBackendTarget,
} from './qaap-docker-orchestrator';
import type { QaapTenantBusyStatus } from './qaap-tenant-busy-probe';

const OWNER = 'Alice';
const KEY = 'alice';
const NEW_IMAGE = 'sha256:new';
const OLD_IMAGE = 'sha256:old';
const TARGET = { containerId: 'container-1', containerName: 'qaap-backend-alice', host: '127.0.0.1', port: 4000 } as unknown as QaapTenantBackendTarget;

/** The private state the refresh touches, reached through a cast in the tests. */
interface RefreshInternals {
    deferredTenantBackendRecreations: Set<string>;
    tenantImageStaleCache: Map<string, { readonly stale: boolean; readonly at: number }>;
    tenantBackendEnsurePromises: Map<string, Promise<QaapTenantBackendTarget>>;
    runtimeStore: unknown;
    runtimeMetrics: unknown;
}

/**
 * Orchestrator whose Docker and tenant-HTTP touch points are plain fields. The refresh logic
 * (`refreshStaleTenantBackendInBackground`, `shareTenantEnsureOperation`, `ensureTenantBackend`) runs unchanged;
 * the recreation itself (`createOrValidateTenantBackend`) is stubbed, because its deferral branch needs a daemon.
 */
class RefreshTestOrchestrator extends QaapDockerOrchestrator {
    /** Image the serving tag points at. */
    currentImage = NEW_IMAGE;
    /** Image the tenant's backend container was created from. */
    containerImage = OLD_IMAGE;
    running = true;
    paused = false;
    managed = true;
    busyStatus: QaapTenantBusyStatus | undefined = { busy: false, runningTasks: 0 };
    probeCount = 0;
    /** Leave the stale container in place and register a deferral, as Docker does when a turn started meanwhile. */
    deferRecreation = false;
    failRecreation: Error | undefined;
    readonly createCalls: QaapTenantBackendEnsureOptions[] = [];
    /** When set, recreations wait on it so the tests can interleave other callers. */
    gate: Promise<void> | undefined;

    protected override async getDocker(): Promise<Dockerode> {
        const self = this;
        return {
            getContainer: (): unknown => ({
                inspect: async (): Promise<unknown> => ({
                    Id: 'container-1',
                    Image: self.containerImage,
                    State: { Running: self.running, Paused: self.paused },
                }),
            }),
            getImage: (): unknown => ({ inspect: async (): Promise<unknown> => ({ Id: self.currentImage }) }),
        } as unknown as Dockerode;
    }

    protected override isManagedTenantBackendFor(): boolean {
        return this.managed;
    }

    override async probeTenantBackendBusy(): Promise<QaapTenantBusyStatus | undefined> {
        this.probeCount += 1;
        return this.busyStatus;
    }

    protected override async createOrValidateTenantBackend(
        _ownerLogin: string,
        _tenantRootHostPath: string,
        options: QaapTenantBackendEnsureOptions = {},
    ): Promise<QaapTenantBackendTarget> {
        this.createCalls.push(options);
        if (this.gate) {
            await this.gate;
        }
        if (this.failRecreation) {
            throw this.failRecreation;
        }
        if (this.deferRecreation) {
            (this as unknown as RefreshInternals).deferredTenantBackendRecreations.add(KEY);
            return TARGET;
        }
        // A recreation thaws and replaces the container, so it comes back running on the serving image.
        this.containerImage = this.currentImage;
        this.running = true;
        this.paused = false;
        return TARGET;
    }
}

describe('QaapDockerOrchestrator tenant background refresh', () => {

    const saved = {
        perTenant: process.env.QAAP_BACKEND_PER_TENANT,
        image: process.env.QAAP_TENANT_DOCKER_IMAGE,
    };

    beforeEach(() => {
        process.env.QAAP_BACKEND_PER_TENANT = '1';
        process.env.QAAP_TENANT_DOCKER_IMAGE = 'qaap-theia:test';
    });

    afterEach(() => {
        restoreEnv('QAAP_BACKEND_PER_TENANT', saved.perTenant);
        restoreEnv('QAAP_TENANT_DOCKER_IMAGE', saved.image);
    });

    it('leaves a backend that already runs the serving image alone', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        orchestrator.containerImage = NEW_IMAGE;
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('current');
        expect(orchestrator.createCalls).to.have.length(0);
        expect(orchestrator.probeCount).to.equal(0);
    });

    it('skips a busy running backend and never recreates it', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        orchestrator.busyStatus = { busy: true, runningTasks: 2 };
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('busy');
        expect(orchestrator.createCalls).to.have.length(0);
    });

    it('skips a running backend that is only unattended (a PR autofix loop waiting for CI)', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        orchestrator.busyStatus = { busy: false, runningTasks: 0, unattended: true };
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('busy');
        expect(orchestrator.createCalls).to.have.length(0);
    });

    it('reports unanswered, and recreates nothing, when a running backend cannot answer the busy probe', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        orchestrator.busyStatus = undefined;
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('unanswered');
        expect(orchestrator.createCalls).to.have.length(0);
    });

    it('refreshes a frozen backend without probing it and reports that it was frozen', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        orchestrator.paused = true;
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('refreshed');
        expect(result.wasPaused).to.equal(true);
        expect(orchestrator.probeCount).to.equal(0);
        expect(orchestrator.createCalls).to.deep.equal([{ interruptRunningTurns: false }]);
        expect(orchestrator.containerImage).to.equal(NEW_IMAGE);
    });

    it('refreshes an idle running backend after probing it, and reports that it was not frozen', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('refreshed');
        expect(result.wasPaused).to.equal(false);
        expect(orchestrator.probeCount).to.equal(1);
        expect(orchestrator.createCalls).to.deep.equal([{ interruptRunningTurns: false }]);
    });

    it('never starts a stopped backend, because nobody asked for it', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        orchestrator.running = false;
        orchestrator.paused = false;
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('current');
        expect(orchestrator.createCalls).to.have.length(0);
    });

    it('refuses to refresh a container that is not the managed backend of the tenant', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        orchestrator.managed = false;
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('failed');
        expect(result.error).to.contain('not the managed backend');
        expect(orchestrator.createCalls).to.have.length(0);
    });

    it('lets a user visit join the running refresh, so the backend is recreated once', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        let release: () => void = () => undefined;
        orchestrator.gate = new Promise<void>(resolve => { release = resolve; });
        const refresh = orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        await waitUntil(() => orchestrator.createCalls.length === 1);
        const visit = orchestrator.ensureTenantBackend(OWNER, '/qaap-test/tenant-root');
        release();
        const [result, target] = await Promise.all([refresh, visit]);
        expect(result.outcome).to.equal('refreshed');
        expect(target.port).to.equal(TARGET.port);
        expect(orchestrator.createCalls).to.have.length(1);
    });

    it('refuses to freeze a backend while its refresh runs', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        let release: () => void = () => undefined;
        orchestrator.gate = new Promise<void>(resolve => { release = resolve; });
        const refresh = orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        await waitUntil(() => orchestrator.createCalls.length === 1);
        expect(await orchestrator.pauseTenantBackend(OWNER)).to.equal(false);
        release();
        await refresh;
    });

    it('reports deferred when Docker keeps the stale backend for running turns, and never freezes it', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        orchestrator.paused = true;
        orchestrator.deferRecreation = true;
        let pauseCalls = 0;
        orchestrator.pauseTenantBackend = async (): Promise<boolean> => {
            pauseCalls += 1;
            return true;
        };
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('deferred');
        expect(result.wasPaused).to.equal(true);
        expect(pauseCalls).to.equal(0);
        expect(orchestrator.containerImage).to.equal(OLD_IMAGE);
    });

    it('fails when the recreation throws, and forgets its in-flight registration', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        orchestrator.failRecreation = new Error('docker unavailable');
        const internals = orchestrator as unknown as RefreshInternals;
        internals.tenantImageStaleCache.set(KEY, { stale: true, at: Date.now() });
        internals.deferredTenantBackendRecreations.add(KEY);
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('failed');
        expect(result.error).to.equal('docker unavailable');
        expect(internals.tenantBackendEnsurePromises.size).to.equal(0);
        // Only a successful refresh clears the caches; a failure leaves the answers for the next run.
        expect(internals.tenantImageStaleCache.has(KEY)).to.equal(true);
        expect(internals.deferredTenantBackendRecreations.has(KEY)).to.equal(true);
    });

    it('clears the stale-image answer and the deferral after a successful refresh', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        const internals = orchestrator as unknown as RefreshInternals;
        internals.tenantImageStaleCache.set(KEY, { stale: true, at: Date.now() });
        internals.deferredTenantBackendRecreations.add(KEY);
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('refreshed');
        expect(internals.tenantImageStaleCache.has(KEY)).to.equal(false);
        expect(internals.deferredTenantBackendRecreations.has(KEY)).to.equal(false);
    });

    it('writes no runtime state, records no metrics and caches no target', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        const internals = orchestrator as unknown as RefreshInternals;
        const forbidden = (): never => {
            throw new Error('the background refresh must not touch this');
        };
        internals.runtimeStore = { setState: forbidden, get: forbidden, touch: forbidden };
        internals.runtimeMetrics = { recordColdStart: forbidden, recordBackendWake: forbidden };
        const result = await orchestrator.refreshStaleTenantBackendInBackground(OWNER);
        expect(result.outcome).to.equal('refreshed');
        expect(orchestrator.getTenantBackendTarget(OWNER)).to.equal(undefined);
    });

    it('never freezes a backend itself: pausing is left to the caller', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        orchestrator.paused = true;
        let pauseCalls = 0;
        orchestrator.pauseTenantBackend = async (): Promise<boolean> => {
            pauseCalls += 1;
            return true;
        };
        expect((await orchestrator.refreshStaleTenantBackendInBackground(OWNER)).outcome).to.equal('refreshed');
        expect(pauseCalls).to.equal(0);
    });

    it('describes the serving image, and reports a stale managed backend only', async () => {
        const orchestrator = new RefreshTestOrchestrator();
        expect(await orchestrator.describeTenantServingImage()).to.deep.equal({ reference: 'qaap-theia:test', id: NEW_IMAGE });
        expect(await orchestrator.isTenantBackendImageStale(OWNER)).to.equal(true);
        orchestrator.containerImage = NEW_IMAGE;
        expect(await orchestrator.isTenantBackendImageStale(OWNER)).to.equal(false);
        orchestrator.managed = false;
        expect(await orchestrator.isTenantBackendImageStale(OWNER)).to.equal(undefined);
    });
});

async function waitUntil(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 400 && !condition(); attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(condition()).to.equal(true);
}

function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }
}
