// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapTenantRuntimePatch, QaapTenantRuntimeRecord } from '../qaap-tenant-runtime-store';

export interface QaapFakeTenantContainer {
    readonly Id: string;
    Image: string;
    readonly State: { Running: boolean; Paused: boolean };
    readonly Config: { Image: string; Env: string[] } & Record<string, unknown>;
    readonly HostConfig: Record<string, unknown>;
    readonly NetworkSettings: { Networks: Record<string, unknown>; Ports: Record<string, unknown> };
    readonly Mounts: unknown[];
}

/** Docker with one image tag per release; `created` counts the backends booted. */
export class QaapFakeTenantDocker {
    readonly containers = new Map<string, QaapFakeTenantContainer>();
    readonly networks = new Map<string, Record<string, unknown>>();
    /** Creation date per image id. */
    readonly images = new Map<string, string>();
    readonly created: string[] = [];
    readonly removed: string[] = [];
    /** Host port Docker publishes for the relay. */
    port = 43123;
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
        const find = (): QaapFakeTenantContainer => this.containers.get(name) ?? this.missing();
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
            [port, bindings?.[port]?.map(binding => ({ HostIp: binding.HostIp, HostPort: String(this.port) })) ?? null]));
        this.containers.set(name, {
            Id: `${name}-${++this.sequence}`,
            Image: `sha256:${Image.split(':')[1]}`,
            State: { Running: false, Paused: false },
            Config: { ...config, Image } as unknown as QaapFakeTenantContainer['Config'],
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

    async listContainers(): Promise<unknown[]> {
        return [...this.containers].map(([name, info]) => ({
            Id: info.Id, Names: [`/${name}`], Labels: info.Config.Labels, State: info.State.Paused ? 'paused' : info.State.Running ? 'running' : 'exited',
        }));
    }

    get backend(): QaapFakeTenantContainer {
        return [...this.containers].find(([name]) => name.includes('qaap-backend-'))![1];
    }
}

/** One tenant's runtime record, in memory. */
export class QaapFakeTenantRuntimeStore {
    record: QaapTenantRuntimeRecord | undefined;

    get(): QaapTenantRuntimeRecord | undefined {
        return this.record;
    }

    list(): QaapTenantRuntimeRecord[] {
        return this.record ? [this.record] : [];
    }

    touch(tenantLogin: string, _reason: string, at = Date.now()): QaapTenantRuntimeRecord {
        return this.setState(tenantLogin, this.record?.state ?? 'active', { lastActivityAt: new Date(at).toISOString() });
    }

    setState(tenantLogin: string, state: QaapTenantRuntimeRecord['state'], patch: QaapTenantRuntimePatch = {}): QaapTenantRuntimeRecord {
        return this.record = { reaperEnabled: true, ...this.record, ...patch, tenantLogin, state, updatedAt: '' } as QaapTenantRuntimeRecord;
    }
}

const ENVIRONMENT: Record<string, string | undefined> = {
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
    QAAP_TENANT_KEEP_SERVING_ABSOLUTE_MS: undefined,
    QAAP_TENANT_KEEP_SERVING_AFTER_DEPLOY: '1',
    QAAP_TENANT_BACKEND_REFRESH: '1',
    QAAP_TENANT_DOCKER_IMAGE: 'qaap:v1',
    QAAP_PREVIEW_BASE_DOMAIN: undefined,
    QAAP_RPC_COMPRESSION: undefined,
    QAAP_TENANT_MEMORY_LIMIT: undefined,
};

/** Environment of a control plane with one tenant (`alice`) and the switch on; `restore` puts everything back. */
export function useQaapFakeTenantEnvironment(): { readonly tenantRoot: string; restore(): void } {
    const specRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-keep-serving-'));
    const values: Record<string, string | undefined> = {
        ...ENVIRONMENT, QAAP_REPOS_ROOT: path.join(specRoot, 'repos'), QAAP_TENANT_CONFIG_ROOT: path.join(specRoot, 'config'),
    };
    const saved = Object.keys(values).map(key => [key, process.env[key]] as const);
    const apply = (entries: ReadonlyArray<readonly [string, string | undefined]>): void => {
        for (const [key, value] of entries) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    };
    apply(Object.entries(values));
    return {
        tenantRoot: path.join(specRoot, 'repos', 'users', 'alice'),
        restore: () => {
            apply(saved);
            fs.rmSync(specRoot, { recursive: true, force: true });
        },
    };
}
