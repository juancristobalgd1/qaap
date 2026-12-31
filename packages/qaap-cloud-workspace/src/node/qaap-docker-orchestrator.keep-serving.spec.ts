// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type * as Dockerode from 'dockerode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapDockerOrchestrator, type QaapTenantBackendTarget } from './qaap-docker-orchestrator';
import { QaapTenantBackendContract, QAAP_TENANT_BACKEND_SPEC_LABEL } from './qaap-tenant-backend-contract';
import { QaapSqliteConnectionRegistry, QaapSqliteStore } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapTenantRuntimeStore } from './qaap-tenant-runtime-store';
import type { QaapTenantBusyStatus } from './qaap-tenant-busy-probe';
import type { QaapTenantBackendHealthAnswer } from './qaap-tenant-backend-channel';
import { QaapFakeTenantDocker, QaapFakeTenantRuntimeStore, useQaapFakeTenantEnvironment } from './test/qaap-fake-tenant-docker';

const OWNER = 'alice';
const HOUR = 60 * 60 * 1000;

class TestOrchestrator extends QaapDockerOrchestrator {
    healthy = true;
    busy: QaapTenantBusyStatus | undefined = { busy: false, runningTasks: 0 };
    readonly fakeStore = new QaapFakeTenantRuntimeStore();
    protected override readonly runtimeStore: never;

    constructor(readonly fake: QaapFakeTenantDocker, store?: QaapTenantRuntimeStore) {
        super();
        this.runtimeStore = (store ?? this.fakeStore) as never;
    }

    protected override async getDocker(): Promise<Dockerode> {
        return this.fake as unknown as Dockerode;
    }

    protected override async fetchTenantBusyStatus(): Promise<QaapTenantBusyStatus | undefined> {
        return this.busy;
    }

    protected override async requestTenantBackendHealth(): Promise<QaapTenantBackendHealthAnswer> {
        if (!this.healthy) {
            throw new Error('tenant backend health timeout');
        }
        return { statusCode: 200, body: '{"ready":true,"build":"abc"}', setCookie: ['theia-connection-token=t; Path=/'] };
    }

    protected override async waitForTenantBackendReady(): Promise<void> { }
}

describe('QaapDockerOrchestrator keeps serving after a deploy', () => {

    const savedConsole = { info: console.info, warn: console.warn };
    let environment: ReturnType<typeof useQaapFakeTenantEnvironment>;
    let docker: QaapFakeTenantDocker;
    let orchestrator: TestOrchestrator;
    let first: QaapTenantBackendTarget;

    /** A new control plane (no memory of its own) that serves `release`; the runtime store is on disk and survives. */
    const deploy = (release: string): void => {
        const record = orchestrator.fakeStore.record;
        process.env.QAAP_TENANT_DOCKER_IMAGE = `qaap:${release}`;
        orchestrator = new TestOrchestrator(docker);
        orchestrator.fakeStore.record = record;
    };
    const reconnect = (): Promise<QaapTenantBackendTarget> => orchestrator.ensureTenantBackend(OWNER, environment.tenantRoot);

    beforeEach(async () => {
        environment = useQaapFakeTenantEnvironment();
        console.info = console.warn = () => undefined;
        docker = new QaapFakeTenantDocker();
        docker.images.set('sha256:v1', '2026-01-01T00:00:00Z').set('sha256:v2', '2026-01-02T00:00:00Z').set('sha256:v3', '2026-01-03T00:00:00Z');
        orchestrator = new TestOrchestrator(docker);
        first = await reconnect();
        expect(docker.created).to.deep.equal(['qaap:v1']);
    });

    afterEach(() => {
        Object.assign(console, savedConsole);
        environment.restore();
    });

    const expectKept = async (label?: string): Promise<void> => {
        expect((await reconnect()).containerId, label).to.equal(first.containerId);
        expect(docker.created, label).to.deep.equal(['qaap:v1']);
        expect(docker.removed, label).to.deep.equal([]);
    };
    const expectRecreated = async (release = 'v2', label?: string): Promise<void> => {
        expect((await reconnect()).containerId, label).to.not.equal(first.containerId);
        expect(docker.created, label).to.deep.equal(['qaap:v1', `qaap:${release}`]);
    };

    it('routes the reconnecting user to the running backend and reports the update as pending', async () => {
        deploy('v2');
        await expectKept();
        expect(Date.parse(orchestrator.fakeStore.record?.staleImageSince ?? '')).to.be.closeTo(Date.now(), 60_000);
        const update = await orchestrator.getTenantBackendUpdateStatus(OWNER);
        expect([update.updatePending, update.reloadKeepsBuild]).to.deep.equal([true, true]);
        delete process.env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY;
        expect(await orchestrator.getTenantBackendUpdateStatus(OWNER)).to.not.have.property('reloadKeepsBuild');
    });

    it('resumes a frozen backend and keeps it', async () => {
        docker.backend.State.Paused = true;
        deploy('v2');
        await expectKept();
        expect(docker.backend.State.Paused).to.equal(false);
    });

    it('keeps a backend with a running turn, and does not recreate it on the request after the turn', async () => {
        deploy('v2');
        orchestrator.busy = { busy: true, runningTasks: 1 };
        await expectKept('during the turn');
        orchestrator.busy = { busy: false, runningTasks: 0 };
        await orchestrator.retryDeferredTenantBackendRecreations();
        await expectKept('after the turn');
    });

    it('counts the limit from the first deploy, across later ones', async () => {
        deploy('v2');
        await expectKept();
        const since = orchestrator.fakeStore.record?.staleImageSince;
        deploy('v3');
        await expectKept();
        expect(orchestrator.fakeStore.record?.staleImageSince).to.equal(since);
    });

    it('recreates once the limit is used up, and starts a new one', async () => {
        deploy('v2');
        await expectKept();
        orchestrator.fakeStore.setState(OWNER, 'active', { staleImageSince: new Date(Date.now() - 3 * HOUR).toISOString() });
        deploy('v3');
        await expectRecreated('v3');
        expect(orchestrator.fakeStore.record?.staleImageSince).to.equal(undefined);
    });

    it('is replaced by "Update now" and by the background refresh', async () => {
        deploy('v2');
        await expectKept();
        expect(await orchestrator.applyTenantUpdateNow(OWNER)).to.equal(true);
        expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2']);
        deploy('v3');
        await reconnect();
        expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2']);
        expect((await orchestrator.refreshStaleTenantBackendInBackground(OWNER)).outcome).to.equal('refreshed');
        expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2', 'qaap:v3']);
        expect(orchestrator.fakeStore.record?.staleImageSince).to.equal(undefined);
    });

    describe('the time limit is a real limit (point 1 of the review)', () => {
        const stale = (age: number): void => {
            orchestrator.fakeStore.setState(OWNER, 'active', { staleImageSince: new Date(Date.now() - age).toISOString() });
        };
        const refreshOutcome = async (): Promise<string> => (await orchestrator.refreshStaleTenantBackendInBackground(OWNER)).outcome;

        beforeEach(async () => {
            deploy('v2');
            await expectKept();
        });

        it('a turn running within the absolute cap protects an overdue backend', async () => {
            stale(3 * HOUR);
            orchestrator.busy = { busy: true, runningTasks: 1 };
            expect(await refreshOutcome()).to.equal('busy');
            expect(docker.created).to.deep.equal(['qaap:v1']);
        });

        it('an unattended backend with no running turn is not protected once overdue', async () => {
            stale(3 * HOUR);
            orchestrator.busy = { busy: false, runningTasks: 0, unattended: true };
            expect(await refreshOutcome()).to.equal('refreshed');
        });

        it('a backend that does not answer is protected for three checks in a row, then counts as not busy', async () => {
            stale(3 * HOUR);
            orchestrator.busy = undefined;
            for (let check = 1; check <= 3; check += 1) {
                expect(await refreshOutcome(), `check ${check}`).to.equal('unanswered');
            }
            expect(await refreshOutcome()).to.equal('refreshed');
        });

        it('a turn still running past the absolute cap is cut: the backend is replaced whatever /busy says', async () => {
            stale(13 * HOUR);
            orchestrator.busy = { busy: true, runningTasks: 2 };
            expect(await refreshOutcome()).to.equal('refreshed');
            expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2']);
        });

        it('a user visit does not wait for a turn past the absolute cap either', async () => {
            stale(13 * HOUR);
            orchestrator.busy = { busy: true, runningTasks: 1 };
            // A new control plane, so the visit is validated against the serving image again (the target is cached otherwise).
            deploy('v3');
            await reconnect();
            expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v3']);
        });
    });

    const recreatedAtOnce: Array<[string, () => void]> = [
        ['the switch is off', () => { delete process.env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY; }],
        ['the refresher is off', () => { delete process.env.QAAP_TENANT_BACKEND_REFRESH; }],
        ['the backend does not answer', () => { orchestrator.busy = undefined; }],
        ['the backend is stopped', () => { docker.backend.State.Running = false; }],
        ['the master secret was rotated', () => { process.env.QAAP_TENANT_BACKEND_MASTER_SECRET = 'y'.repeat(32); }],
        ['the sealing key was rotated', () => { process.env.QAAP_SECRETS_KEYS = 'k2:bmV3'; }],
        ['a limit changed', () => { process.env.QAAP_MAX_CONCURRENT_AGENTS = '2'; }],
        ['the hardening differs', () => { docker.backend.HostConfig.SecurityOpt = []; }],
        ['an unrequested capability is present in Docker inspect', () => {
            (docker.backend.HostConfig.CapAdd as string[]).push('NET_ADMIN');
        }],
        ['Docker inspect reports an unconfined seccomp profile', () => {
            (docker.backend.HostConfig.SecurityOpt as string[]).push('seccomp=unconfined');
        }],
        ['Docker inspect reports a host device', () => {
            docker.backend.HostConfig.Devices = [{ PathOnHost: '/dev/kvm', PathInContainer: '/dev/kvm', CgroupPermissions: 'rwm' }];
        }],
        ['Docker inspect reports a device request', () => {
            docker.backend.HostConfig.DeviceRequests = [{ Driver: '', Count: -1, DeviceIDs: [], Capabilities: [['gpu']], Options: {} }];
        }],
        ['the backend is too slow for its health check', () => { orchestrator.healthy = false; }],
        ['nothing may be kept (limit 0)', () => { process.env.QAAP_TENANT_KEEP_SERVING_MAX_MS = '0'; }],
        ['the backend was created without the hash of its configuration', () => {
            delete (docker.backend.Config.Labels as Record<string, string>)[QAAP_TENANT_BACKEND_SPEC_LABEL];
        }],
        ['a release created it with one more capability', () => {
            const labels = docker.backend.Config.Labels as Record<string, string>;
            (docker.backend.HostConfig.CapAdd as string[]).push('NET_ADMIN');
            labels[QAAP_TENANT_BACKEND_SPEC_LABEL] = 'hash-of-a-configuration-with-net-admin';
        }],
        ['its image can no longer be read', () => { docker.images.delete('sha256:v1'); }],
        ['the deploy is a rollback', () => { docker.images.set('sha256:v1', '2026-02-01T00:00:00Z'); }],
    ];
    for (const [label, change] of recreatedAtOnce) {
        it(`recreates at once when ${label}`, async () => {
            deploy('v2');
            change();
            await expectRecreated();
        });
    }

    it('accepts Docker inspect defaults for unset device fields while keeping an older image', async () => {
        docker.backend.HostConfig.Devices = [];
        docker.backend.HostConfig.DeviceCgroupRules = undefined;
        docker.backend.HostConfig.DeviceRequests = [];
        deploy('v2');
        await expectKept();
    });

    it('does not apply the new isolation rejection when keep-serving is disabled', async () => {
        deploy('v2');
        delete process.env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY;
        (docker.backend.HostConfig.CapAdd as string[]).push('NET_ADMIN');
        orchestrator.busy = { busy: true, runningTasks: 1 };
        await expectKept();
        expect((await orchestrator.getTenantBackendUpdateStatus(OWNER)).reason).to.equal('agent-turns-running');
    });

    const settings: Array<[string, string]> = [
        ['QAAP_SECRETS_KEYS', 'k1:AAAA'], ['QAAP_PREVIEW_BASE_DOMAIN', 'previews.example'], ['QAAP_RPC_COMPRESSION', '0'],
        ['QAAP_MAX_CONCURRENT_AGENTS', '9'], ['QAAP_TENANT_MEMORY_LIMIT', '1073741824'],
    ];
    for (const [key, value] of settings) {
        it(`recreates at once when ${key} is removed`, async () => {
            docker.containers.delete([...docker.containers.keys()].find(name => name.includes('qaap-backend-'))!);
            process.env[key] = value;
            deploy('v1');
            first = await reconnect();
            docker.created.splice(0, 1);
            docker.removed.length = 0;
            deploy('v2');
            await expectKept('with the setting');
            delete process.env[key];
            deploy('v2');
            await expectRecreated();
        });
    }

    it('starts a new limit after a rollback that ends on the image it already ran', async () => {
        deploy('v2');
        await expectKept();
        deploy('v1');
        await expectKept();
        expect(orchestrator.fakeStore.record?.staleImageSince).to.equal(undefined);
    });

    it('starts the task sandboxes of a kept backend from its own image, and from the serving one afterwards', async () => {
        const image = async (): Promise<string> => (await orchestrator.taskSandboxPlacement(OWNER)).image;
        deploy('v2');
        await reconnect();
        expect(await image()).to.equal('sha256:v1');
        await orchestrator.applyTenantUpdateNow(OWNER);
        expect(await image()).to.equal('qaap:v2');
    });

    it('reports the turns of a running backend that does not answer as unknown, not as none', async () => {
        deploy('v2');
        orchestrator.busy = { busy: true, runningTasks: 2 };
        await expectKept();
        expect(await orchestrator.getTenantBackendUpdateStatus(OWNER)).to.deep.include({ runningTasks: 2 });
        orchestrator.busy = undefined;
        expect((await orchestrator.getTenantBackendUpdateStatus(OWNER)).runningTasksUnknown).to.equal(true);
        docker.backend.State.Running = false;
        expect(await orchestrator.getTenantBackendUpdateStatus(OWNER)).to.not.have.property('runningTasksUnknown');
    });

    it('defers, as before, a backend with a running turn whose configuration also changed', async () => {
        deploy('v2');
        process.env.QAAP_MAX_CONCURRENT_AGENTS = '2';
        orchestrator.busy = { busy: true, runningTasks: 1 };
        await expectKept();
        expect((await orchestrator.getTenantBackendUpdateStatus(OWNER)).reason).to.equal('agent-turns-running');
    });
});

describe('QaapDockerOrchestrator keep-serving with the durable runtime store', () => {
    let dir: string;
    let environment: ReturnType<typeof useQaapFakeTenantEnvironment>;
    let docker: QaapFakeTenantDocker;
    let store: QaapTenantRuntimeStore;
    let orchestrator: TestOrchestrator;

    class DiskRuntimeStore extends QaapTenantRuntimeStore {
        constructor(databasePath: string) {
            super();
            this.databasePath = databasePath;
        }

        protected override getStore(): QaapSqliteStore {
            return this.sqliteStore ??= new QaapSqliteStore({ databasePath: this.databasePath, namespace: 'tenant-runtime' });
        }

        private readonly databasePath: string;
    }

    beforeEach(async () => {
        environment = useQaapFakeTenantEnvironment();
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-keep-runtime-store-'));
        docker = new QaapFakeTenantDocker();
        docker.images.set('sha256:v1', '2026-01-01T00:00:00Z').set('sha256:v2', '2026-01-02T00:00:00Z');
        store = new DiskRuntimeStore(path.join(dir, 'runtime.sqlite'));
        orchestrator = new TestOrchestrator(docker, store);
        await orchestrator.ensureTenantBackend('Alice', environment.tenantRoot);
    });

    afterEach(() => {
        store.dispose();
        QaapSqliteConnectionRegistry.shared.closeUnder(dir);
        environment.restore();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    it('keeps v1 for Alice on v2, refreshes once, and lets concurrent mixed-case ensures share v2', async () => {
        process.env.QAAP_TENANT_DOCKER_IMAGE = 'qaap:v2';
        orchestrator = new TestOrchestrator(docker, store);
        const kept = await orchestrator.ensureTenantBackend('Alice', environment.tenantRoot);
        expect(docker.created).to.deep.equal(['qaap:v1']);
        expect(store.get('ALICE')?.staleImageSince).to.be.a('string');

        const refresh = await orchestrator.refreshStaleTenantBackendInBackground('alice');
        expect(refresh.outcome).to.equal('refreshed');
        expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2']);
        expect(store.get('Alice')?.staleImageSince).to.equal(undefined);

        const refreshed = await orchestrator.ensureTenantBackend('Alice', environment.tenantRoot);
        expect(refreshed.containerId).to.not.equal(kept.containerId);
        const concurrent = await Promise.all([
            orchestrator.ensureTenantBackend('Alice', environment.tenantRoot),
            orchestrator.ensureTenantBackend('alice', environment.tenantRoot),
        ]);
        expect(concurrent.map(target => target.containerId)).to.deep.equal([refreshed.containerId, refreshed.containerId]);
        expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2']);
        expect(store.list().map(record => record.tenantLogin)).to.deep.equal(['alice']);
    });

    it('joins Alice to the v2 refresh already creating and keeps that returned container for the next request', async () => {
        process.env.QAAP_TENANT_DOCKER_IMAGE = 'qaap:v2';
        orchestrator = new TestOrchestrator(docker, store);
        await orchestrator.ensureTenantBackend('Alice', environment.tenantRoot);

        let releaseCreate: (() => void) | undefined;
        let markCreateStarted: (() => void) | undefined;
        const createStarted = new Promise<void>(resolve => { markCreateStarted = resolve; });
        const originalCreate = docker.createContainer.bind(docker);
        docker.createContainer = async options => {
            if (options.Image === 'qaap:v2' && String(options.name).includes('qaap-backend-')) {
                markCreateStarted?.();
                await new Promise<void>(resolve => { releaseCreate = resolve; });
            }
            return originalCreate(options);
        };

        const refreshPromise = orchestrator.refreshStaleTenantBackendInBackground('alice');
        await createStarted;
        const joinedEnsure = orchestrator.ensureTenantBackend('Alice', environment.tenantRoot);
        expect(releaseCreate).to.be.a('function');
        releaseCreate!();

        const refresh = await refreshPromise;
        const joinedTarget = await joinedEnsure;
        expect(refresh.outcome).to.equal('refreshed');
        expect(joinedTarget.containerId).to.equal(docker.backend.Id);
        const nextTarget = await orchestrator.ensureTenantBackend('Alice', environment.tenantRoot);
        expect(nextTarget.containerId).to.equal(joinedTarget.containerId);
        expect(docker.created).to.deep.equal(['qaap:v1', 'qaap:v2']);
    });

    it('preserves a same-digest master container with mixed-case login when stale-image deferral is off', async () => {
        // Model the pre-feature master container: with both flags off it keeps the session spelling in its env.
        delete process.env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY;
        delete process.env.QAAP_TENANT_BACKEND_REFRESH;
        process.env.QAAP_TENANT_DOCKER_IMAGE = 'qaap:v1';
        docker.containers.clear();
        docker.created.length = 0;

        orchestrator = new TestOrchestrator(docker, store);
        const masterBackend = await orchestrator.ensureTenantBackend('Alice', environment.tenantRoot);
        expect(docker.backend.Config.Env).to.contain('QAAP_TENANT_LOGIN=Alice');
        expect(docker.containers.has(masterBackend.containerName)).to.equal(true);

        process.env.QAAP_TENANT_BACKEND_REFRESH = '1';
        process.env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY = '0';
        orchestrator = new TestOrchestrator(docker, store);
        const target = await orchestrator.ensureTenantBackend('Alice', environment.tenantRoot);
        expect(target.containerId).to.equal(masterBackend.containerId);
        expect(target.tenantLogin).to.equal('Alice');
        expect(docker.created).to.deep.equal(['qaap:v1']);
        expect(store.get('Alice')?.tenantLogin).to.equal('alice');
    });

    it('with the switch off, creates no spec label and reports an unanswering backend as unknown turns (point 5, the intended difference from master)', async () => {
        delete process.env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY;
        delete process.env.QAAP_TENANT_BACKEND_REFRESH;
        process.env.QAAP_TENANT_DOCKER_IMAGE = 'qaap:v1';
        docker.containers.clear();
        docker.created.length = 0;
        orchestrator = new TestOrchestrator(docker, store);
        await orchestrator.ensureTenantBackend('Alice', environment.tenantRoot);
        expect((docker.backend.Config.Labels as Record<string, string> | undefined)?.[QAAP_TENANT_BACKEND_SPEC_LABEL]).to.equal(undefined);

        // A new image whose recreation is deferred for a running turn leaves the update pending; then the backend stops answering.
        process.env.QAAP_TENANT_DOCKER_IMAGE = 'qaap:v2';
        orchestrator = new TestOrchestrator(docker, store);
        orchestrator.busy = { busy: true, runningTasks: 1 };
        await orchestrator.ensureTenantBackend('Alice', environment.tenantRoot);
        expect(docker.created).to.deep.equal(['qaap:v1']);
        orchestrator.busy = undefined;
        const update = await orchestrator.getTenantBackendUpdateStatus('Alice');
        // Master says 0 here; the user must be asked instead, with the switch off too.
        expect([update.updatePending, update.runningTasks, update.runningTasksUnknown]).to.deep.equal([true, 0, true]);
        expect(update).to.not.have.property('reloadKeepsBuild');
    });
});

describe('QaapTenantBackendContract', () => {

    it('the absolute cap falls back to 12 h on an empty or invalid value, and never comes before the 2 h keep limit', () => {
        const cap = (value: string | undefined): number => QaapTenantBackendContract.absoluteCapMs({
            QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS: value, QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY: '1', QAAP_TENANT_BACKEND_REFRESH: '1',
        } as NodeJS.ProcessEnv);
        const HOUR_MS = 60 * 60 * 1000;
        expect(cap(undefined)).to.equal(12 * HOUR_MS);
        expect(cap('')).to.equal(12 * HOUR_MS);
        expect(cap('  ')).to.equal(12 * HOUR_MS);
        expect(cap('12h')).to.equal(12 * HOUR_MS);
        expect(cap('-5')).to.equal(12 * HOUR_MS);
        expect(cap('43200000')).to.equal(12 * HOUR_MS);
        expect(cap('14400000')).to.equal(4 * HOUR_MS);
        // Below the keep limit (2 h) the cap would end the backend before it is overdue: it is raised to the limit.
        expect(cap('3600000')).to.equal(2 * HOUR_MS);
        expect(cap('0')).to.equal(2 * HOUR_MS);
    });

    it('is off when the reaper is switched off, because then nothing refreshes a kept backend (point 2)', () => {
        const env = { QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY: '1', QAAP_TENANT_BACKEND_REFRESH: '1', QAAP_TENANT_REAPER_ENABLED: '0' } as NodeJS.ProcessEnv;
        expect(QaapTenantBackendContract.isKeepServingEnabled(env)).to.equal(false);
        expect(QaapTenantBackendContract.isKeepServingEnabled({ ...env, QAAP_TENANT_REAPER_ENABLED: '1' } as NodeJS.ProcessEnv)).to.equal(true);
    });

    it('includes the file where a release asks to replace every backend', () => {
        const file = QaapTenantBackendContract.locate('@theia/qaap-cloud-workspace/resources/qaap-recreate-tenant-backends.txt');
        expect(fs.readFileSync(file!, 'utf8')).to.contain('add ONE line');
    });

    it('fingerprints the compiled protocol files of this build', () => {
        expect(QaapTenantBackendContract.fingerprint()).to.match(/^[0-9a-f]{16}$/);
    });

    it('changes with a file, ignores line endings, and is unknown when a file is missing', () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-contract-'));
        try {
            const file = path.join(directory, 'protocol.js');
            fs.writeFileSync(file, 'a\nb\n');
            const before = QaapTenantBackendContract.compute([file]);
            fs.writeFileSync(file, 'a\r\nb\r\n');
            expect(QaapTenantBackendContract.compute([file])).to.equal(before);
            fs.writeFileSync(file, 'a\nc\n');
            expect(QaapTenantBackendContract.compute([file])).to.not.equal(before);
            expect(QaapTenantBackendContract.compute([file, undefined])).to.equal(undefined);
            expect(QaapTenantBackendContract.compute([path.join(directory, 'gone.js')])).to.equal(undefined);
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });
});
