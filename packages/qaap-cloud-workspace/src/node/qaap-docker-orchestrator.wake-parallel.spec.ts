// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expect } from 'chai';
import * as Dockerode from 'dockerode';
import { QaapDockerOrchestrator } from './qaap-docker-orchestrator';
import { QaapTenantBackendWakeTimeline } from './qaap-tenant-backend-wake-timeline';

interface Deferred<T = void> {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function dockerError(statusCode: number, message: string): Error & { statusCode: number } {
    return Object.assign(new Error(message), { statusCode });
}

interface OrchestratorTestAccess {
    docker: Dockerode | undefined;
    tenantBackendWakeTimelines: Map<string, QaapTenantBackendWakeTimeline>;
    verifiedDockerNodeIds: Set<string>;
    verifiedRunscNodeAt: Map<string, number>;
    getDocker(ownerLogin?: string): Promise<Dockerode>;
    verifyDockerNode(node: { config: { id: string }; docker: Dockerode }): Promise<Record<string, unknown> | undefined>;
    verifyRunscDockerNode(node: { config: { id: string }; docker: Dockerode }, ownerLogin?: string, prefetchedInfo?: Record<string, unknown>): Promise<void>;
    assertRunscAvailable(ownerLogin?: string, prefetchedInfo?: Record<string, unknown>): Promise<void>;
    waitForTenantBackendReady(target: unknown): Promise<void>;
    backendContainerNameForTenant(ownerLogin?: string): string;
    backendIngressRelayNameForTenant(ownerLogin?: string): string;
    backendIngressNetworkNameForTenant(ownerLogin?: string): string;
    getTenantNetworkMode(ownerLogin?: string): string;
    tenantDirectEgressNetworkNameFor(ownerLogin?: string): string;
    createOrValidateTenantBackend(ownerLogin: string, tenantRootHostPath: string, options?: { interruptRunningTurns?: boolean }): Promise<{
        containerId: string;
        containerName: string;
        host: string;
        port: number;
        tenantLogin: string;
    }>;
    ensureTenantNetwork(docker: Dockerode, networkName: string, ownerLogin?: string): Promise<void>;
    ensureTenantDirectEgressNetwork(docker: Dockerode, networkName: string, ownerLogin?: string): Promise<void>;
    ensureTenantIngressNetwork(docker: Dockerode, networkName: string, ownerLogin: string): Promise<void>;
    ensureTenantBackendIngressRelay(
        docker: Dockerode,
        ownerLogin: string,
        backendName: string,
        tenantNetwork: string,
        ingressNetwork: string,
        publishHostIp: string,
    ): Promise<Dockerode.ContainerInspectInfo>;
    removeTenantBackendIngressRelay(docker: Dockerode, ownerLogin: string): Promise<void>;
    tenantRunscExtraHosts(docker: Dockerode, networkMode: string, ownerLogin?: string): Promise<readonly string[]>;
    runsCurrentTenantImage(docker: Dockerode, inspect: Dockerode.ContainerInspectInfo): Promise<boolean>;
}

function asAccess(orchestrator: QaapDockerOrchestrator): OrchestratorTestAccess {
    return orchestrator as unknown as OrchestratorTestAccess;
}

describe('QaapDockerOrchestrator backend wake parallelization (R7-E)', () => {

    const ENV_KEYS = [
        'QAAP_REPOS_ROOT',
        'QAAP_TENANT_CONFIG_ROOT',
        'QAAP_TENANT_DOCKER_IMAGE',
        'QAAP_TENANT_NETWORK_MODE',
        'QAAP_TENANT_BACKEND_MASTER_SECRET',
        'QAAP_DOCKER_PUBLISH_HOST_IP',
        'QAAP_TENANT_EGRESS_PROXY_IMAGE',
        'QAAP_TENANT_RUNTIME',
        'QAAP_DOCKER_NODES',
        'QAAP_DOCKER_HOST',
        'QAAP_CLOUD_MODE',
        'NODE_ENV',
        'QAAP_SKIP_AUTH',
        'QAAP_ALLOW_UNSAFE_DOCKER_CONTROL_PLANE',
    ] as const;

    let savedEnv: Record<string, string | undefined>;
    let specRoot: string;

    beforeEach(() => {
        savedEnv = {};
        for (const key of ENV_KEYS) {
            savedEnv[key] = process.env[key];
        }
        specRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-wake-parallel-'));
        process.env.QAAP_REPOS_ROOT = path.join(specRoot, 'repos');
        process.env.QAAP_TENANT_CONFIG_ROOT = path.join(specRoot, 'config');
        process.env.QAAP_TENANT_DOCKER_IMAGE = 'qaap-wake-parallel:release';
        process.env.QAAP_TENANT_NETWORK_MODE = 'isolated-bridge';
        process.env.QAAP_TENANT_BACKEND_MASTER_SECRET = 'z'.repeat(32);
        process.env.QAAP_DOCKER_PUBLISH_HOST_IP = '127.0.0.1';
        process.env.QAAP_CLOUD_MODE = 'local';
        process.env.NODE_ENV = 'test';
        delete process.env.QAAP_TENANT_EGRESS_PROXY_IMAGE;
        delete process.env.QAAP_TENANT_RUNTIME;
        delete process.env.QAAP_DOCKER_NODES;
        delete process.env.QAAP_DOCKER_HOST;
        delete process.env.QAAP_SKIP_AUTH;
        delete process.env.QAAP_ALLOW_UNSAFE_DOCKER_CONTROL_PLANE;
    });

    afterEach(() => {
        for (const key of ENV_KEYS) {
            if (savedEnv[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = savedEnv[key];
            }
        }
        fs.rmSync(specRoot, { recursive: true, force: true });
    });

    function tenantRoot(login = 'alice'): string {
        return path.join(specRoot, 'repos', 'users', login.toLowerCase());
    }

    function createFakeDocker(options: {
        infoFn?: () => Promise<Record<string, unknown>>;
        onNetworkCreate?: (name: string) => Promise<void>;
        onBackendCreate?: () => Promise<void>;
        onBackendStart?: () => Promise<void>;
        onBackendUnpause?: () => Promise<void>;
        onRelayCreate?: () => Promise<void>;
        onRelayStart?: () => Promise<void>;
        onRelayRemove?: () => Promise<void>;
    } = {}) {
        const networks = new Map<string, {
            Name: string;
            Driver: string;
            Internal: boolean;
            Labels: Record<string, string>;
            Options: Record<string, string>;
        }>();
        const containers = new Map<string, {
            options: Record<string, unknown>;
            info: {
                Id: string;
                Name: string;
                Image: string;
                State: { Running: boolean; Paused: boolean };
                Config: { User?: string; Image?: string; Cmd?: string[]; Env?: string[]; WorkingDir?: string; ExposedPorts?: Record<string, unknown>; Labels: Record<string, string> };
                HostConfig: Record<string, unknown>;
                Mounts: Array<{ Source: string; Destination: string; RW: boolean }>;
                NetworkSettings: {
                    Networks: Record<string, { IPAddress?: string }>;
                    Ports: Record<string, Array<{ HostIp: string; HostPort: string }> | null>;
                };
            };
        }>();

        const docker = {
            info: options.infoFn ?? (async () => ({
                SecurityOptions: ['name=rootless', 'name=seccomp,profile=builtin'],
                Runtimes: {
                    runsc: {
                        path: '/usr/local/lib/qaap-gvisor/20261001.0/runsc',
                        runtimeArgs: ['--platform=systrap', '--directfs=false', '--systemd-cgroup'],
                    },
                },
                NCPU: 4,
                MemTotal: 16 * 1024 ** 3,
            })),
            getImage: (name: string) => ({
                inspect: async () => ({ Id: `img-${name}`, Config: { Labels: {} } }),
            }),
            getNetwork: (name: string) => ({
                inspect: async () => {
                    const found = networks.get(name);
                    if (!found) {
                        throw dockerError(404, `network ${name} not found`);
                    }
                    return found;
                },
                connect: async ({ Container }: { Container: string }) => {
                    const entry = containers.get(Container);
                    if (entry) {
                        entry.info.NetworkSettings.Networks[name] = { IPAddress: '10.200.0.10' };
                    }
                },
                disconnect: async ({ Container }: { Container: string }) => {
                    const entry = containers.get(Container);
                    if (entry) {
                        delete entry.info.NetworkSettings.Networks[name];
                    }
                },
                remove: async () => {
                    networks.delete(name);
                },
            }),
            createNetwork: async (opts: {
                Name: string;
                Driver: string;
                Internal: boolean;
                Labels: Record<string, string>;
                Options: Record<string, string>;
            }) => {
                if (options.onNetworkCreate) {
                    await options.onNetworkCreate(opts.Name);
                }
                const record = {
                    Name: opts.Name,
                    Driver: opts.Driver,
                    Internal: opts.Internal,
                    Labels: { ...opts.Labels },
                    Options: { ...opts.Options },
                };
                networks.set(opts.Name, record);
                return docker.getNetwork(opts.Name);
            },
            getContainer: (name: string) => ({
                inspect: async () => {
                    const found = containers.get(name);
                    if (!found) {
                        throw dockerError(404, `container ${name} not found`);
                    }
                    return found.info;
                },
                start: async () => {
                    const found = containers.get(name);
                    if (!found) {
                        throw dockerError(404, `container ${name} not found`);
                    }
                    if (name.startsWith('qaap-backend-') && options.onBackendStart) {
                        await options.onBackendStart();
                    }
                    if (name.startsWith('qaap-ingress-') && options.onRelayStart) {
                        await options.onRelayStart();
                    }
                    found.info.State.Running = true;
                    found.info.State.Paused = false;
                },
                unpause: async () => {
                    const found = containers.get(name);
                    if (!found) {
                        throw dockerError(404, `container ${name} not found`);
                    }
                    if (name.startsWith('qaap-backend-') && options.onBackendUnpause) {
                        await options.onBackendUnpause();
                    }
                    found.info.State.Paused = false;
                },
                update: async () => undefined,
                remove: async () => {
                    if (name.startsWith('qaap-ingress-') && options.onRelayRemove) {
                        await options.onRelayRemove();
                    }
                    containers.delete(name);
                },
            }),
            createContainer: async (opts: {
                name: string;
                Image: string;
                User?: string;
                Cmd?: string[];
                Env?: string[];
                WorkingDir?: string;
                ExposedPorts?: Record<string, unknown>;
                Labels?: Record<string, string>;
                HostConfig?: Record<string, unknown>;
            }) => {
                const isBackend = opts.name.startsWith('qaap-backend-');
                const isRelay = opts.name.startsWith('qaap-ingress-');
                if (isBackend && options.onBackendCreate) {
                    await options.onBackendCreate();
                }
                if (isRelay && options.onRelayCreate) {
                    await options.onRelayCreate();
                }
                const binds = (opts.HostConfig?.Binds as string[] | undefined) ?? [];
                const mounts = binds.map(bind => {
                    const parts = bind.split(':');
                    const mode = parts[parts.length - 1];
                    const dest = parts[parts.length - 2];
                    const src = parts.slice(0, -2).join(':');
                    return { Source: src, Destination: dest, RW: mode !== 'ro' };
                });
                const networkMode = String(opts.HostConfig?.NetworkMode ?? 'default');
                containers.set(opts.name, {
                    options: opts as unknown as Record<string, unknown>,
                    info: {
                        Id: isBackend ? 'backend-id' : isRelay ? 'relay-id' : `${opts.name}-id`,
                        Name: `/${opts.name}`,
                        Image: `img-${opts.Image}`,
                        State: { Running: false, Paused: false },
                        Config: {
                            User: opts.User,
                            Image: opts.Image,
                            Cmd: opts.Cmd,
                            Env: opts.Env,
                            WorkingDir: opts.WorkingDir,
                            ExposedPorts: opts.ExposedPorts,
                            Labels: { ...(opts.Labels ?? {}) },
                        },
                        HostConfig: { ...(opts.HostConfig ?? {}) },
                        Mounts: mounts,
                        NetworkSettings: {
                            Networks: { [networkMode]: { IPAddress: '10.200.0.5' } },
                            Ports: {
                                '4873/tcp': isRelay ? [{ HostIp: '127.0.0.1', HostPort: '43123' }] : null,
                            },
                        },
                    },
                });
                return docker.getContainer(opts.name);
            },
        } as unknown as Dockerode;

        return { docker, networks, containers };
    }

    function createOrchestrator(docker: Dockerode): QaapDockerOrchestrator {
        const orchestrator = new QaapDockerOrchestrator();
        const acc = asAccess(orchestrator);
        acc.docker = docker;
        acc.getDocker = async () => docker;
        acc.waitForTenantBackendReady = async () => undefined;
        return orchestrator;
    }

    it('calls docker.info() only once when runsc is active on a newly verified hosted node and still enforces all checks', async () => {
        process.env.QAAP_CLOUD_MODE = 'docker';
        process.env.QAAP_TENANT_RUNTIME = 'runsc';
        let infoCalls = 0;
        const fake = createFakeDocker({
            infoFn: async () => {
                infoCalls++;
                return {
                    SecurityOptions: ['name=rootless', 'name=seccomp,profile=builtin'],
                    Runtimes: {
                    runsc: {
                        path: '/usr/local/lib/qaap-gvisor/20261001.0/runsc',
                        runtimeArgs: ['--platform=systrap', '--directfs=false', '--systemd-cgroup'],
                    },
                },
                };
            },
        });
        const orchestrator = createOrchestrator(fake.docker);
        const acc = asAccess(orchestrator);
        const node = { config: { id: 'node-1' }, docker: fake.docker };

        const verified = await acc.verifyDockerNode(node);
        expect(verified).to.not.equal(undefined);
        expect(infoCalls).to.equal(1);

        await acc.verifyRunscDockerNode(node, 'alice', verified);
        expect(infoCalls).to.equal(1);

        // Simulate cache expiry: must call docker.info() fresh because no info is persisted on the instance.
        acc.verifiedRunscNodeAt.set('node-1', Date.now() - 10 * 60 * 1000);
        await acc.verifyRunscDockerNode(node, 'alice');
        expect(infoCalls).to.equal(2);
    });

    it('still refuses runsc if the single docker.info() response lacks the runsc runtime', async () => {
        process.env.QAAP_CLOUD_MODE = 'docker';
        process.env.QAAP_TENANT_RUNTIME = 'runsc';
        let infoCalls = 0;
        const fake = createFakeDocker({
            infoFn: async () => {
                infoCalls++;
                return {
                    SecurityOptions: ['name=rootless', 'name=seccomp,profile=builtin'],
                    Runtimes: { runc: { path: 'runc' } },
                };
            },
        });
        const orchestrator = createOrchestrator(fake.docker);
        const acc = asAccess(orchestrator);
        const node = { config: { id: 'node-missing-runsc' }, docker: fake.docker };

        const verified = await acc.verifyDockerNode(node);
        expect(infoCalls).to.equal(1);

        let errorMessage = '';
        try {
            await acc.verifyRunscDockerNode(node, 'alice', verified);
        } catch (error) {
            errorMessage = (error as Error).message;
        }
        expect(errorMessage).to.include('runsc');
        expect(infoCalls).to.equal(1);
    });

    it('does not reuse a prior verifyDockerNode response across separate operations when the daemon changes before wake', async () => {
        process.env.QAAP_CLOUD_MODE = 'docker';
        process.env.QAAP_TENANT_RUNTIME = 'runsc';
        let infoCalls = 0;
        let hasRunsc = true;
        const fake = createFakeDocker({
            infoFn: async () => {
                infoCalls++;
                return {
                    SecurityOptions: ['name=rootless', 'name=seccomp,profile=builtin'],
                    Runtimes: hasRunsc
                        ? {
                            runsc: {
                                path: '/usr/local/lib/qaap-gvisor/20261001.0/runsc',
                                runtimeArgs: ['--platform=systrap', '--directfs=false', '--systemd-cgroup'],
                            },
                        }
                        : { runc: { path: 'runc' } },
                };
            },
        });
        const orchestrator = createOrchestrator(fake.docker);
        const acc = asAccess(orchestrator);
        const node = { config: { id: 'node-reconfigured' }, docker: fake.docker };

        // Simulate an unrelated operation (e.g. listManagedTenantContainers / taskSandboxToolchainPlacements)
        // calling verifyDockerNode without subsequently calling assertRunscAvailable.
        await acc.verifyDockerNode(node);
        expect(infoCalls).to.equal(1);

        // Daemon is reconfigured before the first tenant wake.
        hasRunsc = false;

        let errorMessage = '';
        try {
            await acc.verifyRunscDockerNode(node, 'alice');
        } catch (error) {
            errorMessage = (error as Error).message;
        }
        expect(infoCalls).to.equal(2);
        expect(errorMessage).to.include('runsc');
    });

    it('runs the three tenant network preparations in parallel and chains tenantRunscExtraHosts after ensureTenantNetwork', async () => {
        const fake = createFakeDocker();
        const orchestrator = createOrchestrator(fake.docker);
        const acc = asAccess(orchestrator);
        const events: string[] = [];
        let inFlight = 0;
        let maxInFlight = 0;
        const allStarted = createDeferred();
        let startedCount = 0;

        const markNetwork = async (label: string): Promise<void> => {
            events.push(`${label}:start`);
            inFlight++;
            startedCount++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            if (startedCount === 3) {
                allStarted.resolve();
            }
            await allStarted.promise;
            inFlight--;
            events.push(`${label}:end`);
        };

        acc.ensureTenantNetwork = async () => markNetwork('tenant');
        acc.ensureTenantDirectEgressNetwork = async () => markNetwork('egress');
        acc.ensureTenantIngressNetwork = async () => markNetwork('ingress');
        acc.tenantRunscExtraHosts = async () => {
            events.push('extraHosts');
            return [];
        };

        await acc.createOrValidateTenantBackend('alice', tenantRoot('alice'));

        expect(maxInFlight).to.equal(3);
        expect(events.indexOf('extraHosts')).to.be.greaterThan(events.indexOf('tenant:end'));
    });

    it('overlaps backend container creation/start with ensureTenantBackendIngressRelay', async () => {
        const backendStarted = createDeferred();
        const relayStarted = createDeferred();
        let inFlight = 0;
        let maxInFlight = 0;

        const fake = createFakeDocker({
            onBackendCreate: async () => {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                backendStarted.resolve();
                await relayStarted.promise;
                inFlight--;
            },
            onRelayCreate: async () => {
                inFlight++;
                maxInFlight = Math.max(maxInFlight, inFlight);
                relayStarted.resolve();
                await backendStarted.promise;
                inFlight--;
            },
        });
        const orchestrator = createOrchestrator(fake.docker);
        const target = await asAccess(orchestrator).createOrValidateTenantBackend('alice', tenantRoot('alice'));

        expect(maxInFlight).to.equal(2);
        expect(target.containerId).to.equal('backend-id');
        expect(target.port).to.equal(43123);
        const sample = asAccess(orchestrator).tenantBackendWakeTimelines.get('alice')?.sample(100, true);
        expect(sample?.action).to.equal('created');
        expect(Object.keys(sample?.phases ?? {})).to.have.members(['prepare', 'container', 'relay', 'ready']);
    });

    it('waits for relay to settle before throwing when backend creation fails', async () => {
        let relaySettled = false;
        const relayGate = createDeferred();
        const fake = createFakeDocker({
            onBackendCreate: async () => {
                await delay(10);
                throw new Error('backend create boom');
            },
            onRelayCreate: async () => {
                await relayGate.promise;
                relaySettled = true;
            },
        });
        const orchestrator = createOrchestrator(fake.docker);
        const wakePromise = asAccess(orchestrator).createOrValidateTenantBackend('alice', tenantRoot('alice'));

        await delay(30);
        expect(relaySettled).to.equal(false);
        relayGate.resolve();

        let caught: Error | undefined;
        try {
            await wakePromise;
        } catch (error) {
            caught = error as Error;
        }
        expect(relaySettled).to.equal(true);
        expect(caught?.message).to.equal('backend create boom');
    });

    it('waits for backend to settle before throwing when relay creation fails', async () => {
        let backendSettled = false;
        const backendGate = createDeferred();
        const fake = createFakeDocker({
            onBackendCreate: async () => {
                await backendGate.promise;
                backendSettled = true;
            },
            onRelayCreate: async () => {
                await delay(10);
                throw new Error('relay create boom');
            },
        });
        const orchestrator = createOrchestrator(fake.docker);
        const wakePromise = asAccess(orchestrator).createOrValidateTenantBackend('alice', tenantRoot('alice'));

        await delay(30);
        expect(backendSettled).to.equal(false);
        backendGate.resolve();

        let caught: Error | undefined;
        try {
            await wakePromise;
        } catch (error) {
            caught = error as Error;
        }
        expect(backendSettled).to.equal(true);
        expect(caught?.message).to.equal('relay create boom');
    });

    it('waits for sibling networks to settle when one network fails in prepare', async () => {
        let ingressSettled = false;
        const ingressGate = createDeferred();
        const fake = createFakeDocker();
        const orchestrator = createOrchestrator(fake.docker);
        const acc = asAccess(orchestrator);

        acc.ensureTenantNetwork = async () => undefined;
        acc.tenantRunscExtraHosts = async () => [];
        acc.ensureTenantDirectEgressNetwork = async () => {
            await delay(10);
            throw new Error('egress network boom');
        };
        acc.ensureTenantIngressNetwork = async () => {
            await ingressGate.promise;
            ingressSettled = true;
        };

        const wakePromise = acc.createOrValidateTenantBackend('alice', tenantRoot('alice'));
        await delay(30);
        expect(ingressSettled).to.equal(false);
        ingressGate.resolve();

        let caught: Error | undefined;
        try {
            await wakePromise;
        } catch (error) {
            caught = error as Error;
        }
        expect(ingressSettled).to.equal(true);
        expect(caught?.message).to.equal('egress network boom');
    });

    it('overlaps unpause with relay start when resuming a paused backend', async () => {
        const fake1 = createFakeDocker();
        const orch1 = createOrchestrator(fake1.docker);
        const acc1 = asAccess(orch1);
        await acc1.createOrValidateTenantBackend('alice', tenantRoot('alice'));

        const backendName = acc1.backendContainerNameForTenant('alice');
        const relayName = acc1.backendIngressRelayNameForTenant('alice');
        fake1.containers.get(backendName)!.info.State.Paused = true;
        fake1.containers.get(relayName)!.info.State.Running = false;

        const unpauseStarted = createDeferred();
        const relayStarted = createDeferred();
        let maxInFlight = 0;
        let inFlight = 0;
        const origGetContainer = fake1.docker.getContainer.bind(fake1.docker);
        fake1.docker.getContainer = ((name: string) => {
            const handle = origGetContainer(name);
            return {
                ...handle,
                unpause: async () => {
                    inFlight++;
                    maxInFlight = Math.max(maxInFlight, inFlight);
                    unpauseStarted.resolve();
                    await relayStarted.promise;
                    inFlight--;
                    return handle.unpause();
                },
                start: async () => {
                    if (name === relayName) {
                        inFlight++;
                        maxInFlight = Math.max(maxInFlight, inFlight);
                        relayStarted.resolve();
                        await unpauseStarted.promise;
                        inFlight--;
                    }
                    return handle.start();
                },
            };
        }) as unknown as Dockerode['getContainer'];

        await acc1.createOrValidateTenantBackend('alice', tenantRoot('alice'));
        expect(maxInFlight).to.equal(2);
        const sample = acc1.tenantBackendWakeTimelines.get('alice')?.sample(50, true);
        expect(sample?.action).to.equal('resumed');
    });

    it('removes stale backend and relay sequentially before starting the parallel replacement', async () => {
        const events: string[] = [];
        const fake = createFakeDocker({
            onRelayRemove: async () => {
                events.push('relay:remove');
            },
            onRelayCreate: async () => {
                events.push('relay:create');
            },
            onBackendCreate: async () => {
                events.push('backend:create');
            },
        });
        const orchestrator = createOrchestrator(fake.docker);
        const acc = asAccess(orchestrator);
        await acc.createOrValidateTenantBackend('alice', tenantRoot('alice'));
        events.length = 0;

        const backendName = acc.backendContainerNameForTenant('alice');
        // Mark the backend stale by changing its image ID.
        fake.containers.get(backendName)!.info.Image = 'img-old-stale-image';
        acc.runsCurrentTenantImage = async (_docker, inspect) => inspect.Image !== 'img-old-stale-image';

        await acc.createOrValidateTenantBackend('alice', tenantRoot('alice'), { interruptRunningTurns: true });
        expect(events[0]).to.equal('relay:remove');
        expect(events.slice(1)).to.have.members(['relay:create', 'backend:create']);
    });
});
