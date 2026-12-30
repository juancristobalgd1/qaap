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
import { QaapTenantBackendContract, QAAP_TENANT_BACKEND_CONTRACT_ENV } from './qaap-tenant-backend-contract';
import type { QaapTenantBusyStatus } from './qaap-tenant-busy-probe';
import type { QaapTenantRuntimePatch, QaapTenantRuntimeRecord } from './qaap-tenant-runtime-store';

const OWNER = 'alice';
const HOUR = 60 * 60 * 1000;

interface FakeContainer {
    readonly Id: string;
    Image: string;
    readonly State: { Running: boolean; Paused: boolean };
    readonly Config: { Image: string; Env: string[] } & Record<string, unknown>;
    readonly HostConfig: Record<string, unknown>;
    readonly NetworkSettings: { Networks: Record<string, unknown>; Ports: Record<string, unknown> };
    readonly Mounts: unknown[];
}

/** Docker with one image tag per release; `created` counts the backends booted. */
class FakeDocker {
    readonly containers = new Map<string, FakeContainer>();
    readonly networks = new Map<string, Record<string, unknown>>();
    /** Creation date per image id. */
    readonly images = new Map<string, string>();
    readonly created: string[] = [];
    readonly removed: string[] = [];
    private sequence = 0;

    protected missing(): never {
        throw Object.assign(new Error('no such object'), { statusCode: 404 });
    }

    getImage(reference: string): unknown {
        return {
            inspect: async () => {
                const id = reference.startsWith('sha256:') ? reference : `sha256:${reference.split(':')[1]}`;
                const Created = this.images.get(id);
                return Created ? { Id: id, Created } : this.missing();
            },
        };
    }

    getContainer(name: string): unknown {
        const find = (): FakeContainer => this.containers.get(name) ?? this.missing();
        return {
            inspect: async () => find(),
            start: async () => { find().State.Running = true; },
            unpause: async () => { find().State.Paused = false; },
            update: async () => undefined,
            remove: async () => { find(); this.containers.delete(name); this.removed.push(name); },
        };
    }

    getNetwork(name: string): unknown {
        const find = (): Record<string, unknown> => this.networks.get(name) ?? this.missing();
        return {
            inspect: async () => find(),
            connect: async (options: { Container: string }) => { this.containers.get(options.Container)!.NetworkSettings.Networks[name] = {}; },
            disconnect: async (options: { Container: string }) => { delete this.containers.get(options.Container)!.NetworkSettings.Networks[name]; },
        };
    }

    async createNetwork(options: Record<string, unknown>): Promise<unknown> {
        this.networks.set(String(options.Name), { Driver: 'bridge', Internal: false, Labels: {}, Options: {}, ...options });
        return this.getNetwork(String(options.Name));
    }

    async createContainer(options: Record<string, unknown>): Promise<unknown> {
        const { name, HostConfig, Image, ...config } = options as { name: string; HostConfig: Record<string, unknown>; Image: string };
        const network = String(HostConfig.NetworkMode);
        const bindings = HostConfig.PortBindings as Record<string, Array<{ HostIp: string }>> | undefined;
        const Ports = Object.fromEntries(Object.keys((config as { ExposedPorts?: object }).ExposedPorts ?? {}).map(port =>
            // eslint-disable-next-line no-null/no-null
            [port, bindings?.[port]?.map(binding => ({ HostIp: binding.HostIp, HostPort: '43123' })) ?? null]));
        this.containers.set(name, {
            Id: `${name}-${++this.sequence}`,
            Image: `sha256:${Image.split(':')[1]}`,
            State: { Running: false, Paused: false },
            Config: { ...config, Image } as unknown as FakeContainer['Config'],
            HostConfig: { ...HostConfig, PidMode: 'private', IpcMode: 'private' },
            NetworkSettings: { Networks: { [network]: {} }, Ports },
            Mounts: ((HostConfig.Binds as string[] | undefined) ?? []).map(bind => {
                // From the right: a Windows source has a colon of its own.
                const parts = bind.split(':');
                parts.pop();
                const Destination = parts.pop();
                return { Source: parts.join(':'), Destination, RW: true };
            }),
        });
        if (name.includes('qaap-backend-')) {
            this.created.push(Image);
        }
        return this.getContainer(name);
    }

    get backend(): FakeContainer {
        return [...this.containers].find(([name]) => name.includes('qaap-backend-'))![1];
    }
}

class FakeStore {
    record: QaapTenantRuntimeRecord | undefined;

    get(): QaapTenantRuntimeRecord | undefined {
        return this.record;
    }

    setState(tenantLogin: string, state: QaapTenantRuntimeRecord['state'], patch: QaapTenantRuntimePatch = {}): QaapTenantRuntimeRecord {
        return this.record = { reaperEnabled: true, ...this.record, ...patch, tenantLogin, state, updatedAt: '' } as QaapTenantRuntimeRecord;
    }
}

class TestOrchestrator extends QaapDockerOrchestrator {
    busy: QaapTenantBusyStatus | undefined = { busy: false, runningTasks: 0 };
    readonly fakeStore = new FakeStore();
    protected override readonly runtimeStore = this.fakeStore as never;

    constructor(readonly fake: FakeDocker) {
        super();
    }

    protected override async getDocker(): Promise<Dockerode> {
        return this.fake as unknown as Dockerode;
    }

    protected override async fetchTenantBusyStatus(): Promise<QaapTenantBusyStatus | undefined> {
        return this.busy;
    }

    protected override async waitForTenantBackendReady(): Promise<void> { }
}

describe('QaapDockerOrchestrator keeps serving after a deploy', () => {

    const ENV: Record<string, string | undefined> = {
        QAAP_BACKEND_PER_TENANT: '1',
        QAAP_TENANT_NETWORK_MODE: 'isolated-bridge',
        QAAP_TENANT_BACKEND_MASTER_SECRET: 'x'.repeat(32),
        QAAP_DOCKER_PUBLISH_HOST_IP: '127.0.0.1',
        QAAP_DOCKER_ROOTLESS: '1',
        QAAP_TENANT_CONTAINER_UID: '0',
        QAAP_TENANT_CONTAINER_GID: '0',
        QAAP_TENANT_EGRESS_PROXY_IMAGE: undefined,
        QAAP_DOCKER_NODES: undefined,
        QAAP_SECRETS_KEYS: undefined,
        QAAP_MAX_CONCURRENT_AGENTS: undefined,
        QAAP_TENANT_KEEP_SERVING_MAX_MS: undefined,
        QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY: '1',
        QAAP_TENANT_BACKEND_REFRESH: '1',
        QAAP_TENANT_DOCKER_IMAGE: 'qaap:v1',
        QAAP_REPOS_ROOT: undefined,
        QAAP_TENANT_CONFIG_ROOT: undefined,
    };
    const saved: Record<string, string | undefined> = {};
    const savedConsole = { info: console.info, warn: console.warn };
    let specRoot: string;
    let root: string;
    let docker: FakeDocker;
    let orchestrator: TestOrchestrator;
    let first: QaapTenantBackendTarget;

    const setEnv = (key: string, value: string | undefined): void => {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    };

    /** A new control plane (no memory of its own) that serves `release`; the runtime store is on disk and survives. */
    const deploy = (release: string): void => {
        const record = orchestrator.fakeStore.record;
        process.env.QAAP_TENANT_DOCKER_IMAGE = `qaap:${release}`;
        orchestrator = new TestOrchestrator(docker);
        orchestrator.fakeStore.record = record;
    };
    const reconnect = (): Promise<QaapTenantBackendTarget> => orchestrator.ensureTenantBackend(OWNER, root);

    beforeEach(async () => {
        specRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-keep-serving-'));
        root = path.join(specRoot, 'repos', 'users', OWNER);
        for (const key of Object.keys(ENV)) {
            saved[key] = process.env[key];
            setEnv(key, ENV[key]);
        }
        process.env.QAAP_REPOS_ROOT = path.join(specRoot, 'repos');
        process.env.QAAP_TENANT_CONFIG_ROOT = path.join(specRoot, 'config');
        console.info = console.warn = () => undefined;
        docker = new FakeDocker();
        docker.images.set('sha256:v1', '2026-01-01T00:00:00Z').set('sha256:v2', '2026-01-02T00:00:00Z').set('sha256:v3', '2026-01-03T00:00:00Z');
        orchestrator = new TestOrchestrator(docker);
        first = await reconnect();
        expect(docker.created).to.deep.equal(['qaap:v1']);
    });

    afterEach(() => {
        Object.assign(console, savedConsole);
        for (const key of Object.keys(ENV)) {
            setEnv(key, saved[key]);
        }
        fs.rmSync(specRoot, { recursive: true, force: true });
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
        orchestrator.fakeStore.setState(OWNER, 'active', { staleImageSince: new Date(Date.now() - 13 * HOUR).toISOString() });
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

    const recreatedAtOnce: Array<[string, () => void]> = [
        ['the switch is off', () => { delete process.env.QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY; }],
        ['the refresher is off', () => { delete process.env.QAAP_TENANT_BACKEND_REFRESH; }],
        ['the backend does not answer', () => { orchestrator.busy = undefined; }],
        ['the backend is stopped', () => { docker.backend.State.Running = false; }],
        ['the master secret was rotated', () => { process.env.QAAP_TENANT_BACKEND_MASTER_SECRET = 'y'.repeat(32); }],
        ['the sealing key was rotated', () => { process.env.QAAP_SECRETS_KEYS = 'k2:bmV3'; }],
        ['a limit changed', () => { process.env.QAAP_MAX_CONCURRENT_AGENTS = '2'; }],
        ['the hardening differs', () => { docker.backend.HostConfig.SecurityOpt = []; }],
        ['the protocol differs', () => {
            const env = docker.backend.Config.Env;
            env[env.findIndex(entry => entry.startsWith(`${QAAP_TENANT_BACKEND_CONTRACT_ENV}=`))] = `${QAAP_TENANT_BACKEND_CONTRACT_ENV}=another`;
        }],
        ['the backend predates the protocol stamp', () => {
            docker.backend.Config.Env = docker.backend.Config.Env.filter(entry => !entry.startsWith(`${QAAP_TENANT_BACKEND_CONTRACT_ENV}=`));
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

    it('defers, as before, a backend with a running turn whose configuration also changed', async () => {
        deploy('v2');
        process.env.QAAP_MAX_CONCURRENT_AGENTS = '2';
        orchestrator.busy = { busy: true, runningTasks: 1 };
        await expectKept();
        expect((await orchestrator.getTenantBackendUpdateStatus(OWNER)).reason).to.equal('agent-turns-running');
    });
});

describe('QaapTenantBackendContract', () => {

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
