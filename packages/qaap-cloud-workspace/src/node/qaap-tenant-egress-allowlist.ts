// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    resolveQaapParallelRoot,
    resolveQaapReposRoot,
    resolveQaapTenantConfigRoot,
    resolveQaapWorktreesRoot,
    tenantSegmentKey,
} from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapSqliteStore, resolveQaapSqlitePath } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QAAP_TENANT_EGRESS_MAX_HOSTS, type QaapTenantEgressHost } from '@theia/qaap-shared-core/lib/common/qaap-tenant-egress-client';
import {
    QAAP_REMOTE_SSH_EGRESS_HOSTS_FILE,
    QAAP_REMOTE_SSH_EGRESS_HOSTS_SENTINEL,
    QAAP_REMOTE_SSH_EGRESS_HTPASSWD_FILE,
    QAAP_REMOTE_SSH_EGRESS_IPS_FILE,
    QAAP_REMOTE_SSH_EGRESS_IPS_SENTINEL,
    QAAP_REMOTE_SSH_EGRESS_PLATFORM_IPS_FILE,
    QAAP_REMOTE_SSH_EGRESS_PLATFORM_IPS_SENTINEL,
} from '@theia/qaap-remote/lib/node/qaap-remote-ssh-egress-lists';

/** Where the per-tenant directory appears inside the tenant's Squid container (a DIRECTORY mount). */
export const QAAP_TENANT_EGRESS_SQUID_DIR = '/etc/squid/tenant';
/** The file Squid reads (`acl tenant_domains dstdomain "/etc/squid/tenant/domains.txt"`). */
export const QAAP_TENANT_EGRESS_DOMAINS_FILE = 'domains.txt';
/**
 * Always the first line, so the ACL file is never empty (Squid refuses to parse an empty dstdomain
 * file with a warning that some versions treat as an error). `.invalid` is reserved (RFC 2606): it never resolves.
 */
export const QAAP_TENANT_EGRESS_SENTINEL = '.invalid';

/** One row of `tenant_egress_hosts`: the key is `<login>/<host>`. */
interface QaapTenantEgressRow {
    readonly login: string;
    readonly host: string;
    readonly source: string;
    readonly createdAt: string;
}

export type QaapTenantEgressAddResult =
    | { readonly status: 'added' | 'exists'; readonly entry: QaapTenantEgressHost }
    | { readonly status: 'limit' };

/**
 * The extra hosts each tenant may reach through its Squid proxy, and their materialization as a file the
 * proxy reads. The control plane is the only writer: the directory lives OUTSIDE every tree a tenant can
 * write (tenant data, repos, worktrees, parallel roots) and is only ever mounted read-only into that
 * tenant's own Squid container, so a workspace cannot widen its own egress.
 */
@injectable()
export class QaapTenantEgressAllowlist {

    protected sqliteStore: QaapSqliteStore | undefined;
    /** Serializes writes per tenant so a slow snapshot never lands after a newer one. */
    protected readonly writes = new Map<string, Promise<unknown>>();

    /** Control-plane data root, the parent of everything this class stores (`~/.qaap` by default). */
    protected dataRoot(): string {
        return path.resolve(process.env.QAAP_TENANT_EGRESS_DATA_ROOT?.trim() || path.join(os.homedir(), '.qaap'));
    }

    /** Root of the per-tenant directories (`<data root>/egress`). */
    egressRoot(): string {
        return path.join(this.dataRoot(), 'egress');
    }

    /** `<data root>/egress/<tenant-hash>`: the hash keeps logins (and their spelling) out of the path. */
    directoryFor(login: string): string {
        return path.join(this.egressRoot(), this.tenantHash(login));
    }

    list(login: string): QaapTenantEgressHost[] {
        const prefix = `${this.normalizeLogin(login)}/`;
        return this.store().list<QaapTenantEgressRow>()
            .filter(([key]) => key.startsWith(prefix))
            .map(([, row]) => this.toEntry(row))
            .sort((a, b) => a.host.localeCompare(b.host));
    }

    add(login: string, host: string, source: string): QaapTenantEgressAddResult {
        const key = this.keyFor(login, host);
        const existing = this.store().get<QaapTenantEgressRow>(key);
        if (existing) {
            return { status: 'exists', entry: this.toEntry(existing) };
        }
        if (this.list(login).length >= QAAP_TENANT_EGRESS_MAX_HOSTS) {
            return { status: 'limit' };
        }
        const row: QaapTenantEgressRow = { login: this.normalizeLogin(login), host, source, createdAt: new Date().toISOString() };
        this.store().set(key, row);
        return { status: 'added', entry: this.toEntry(row) };
    }

    protected toEntry(row: QaapTenantEgressRow): QaapTenantEgressHost {
        return { host: row.host, source: row.source, createdAt: row.createdAt };
    }

    remove(login: string, host: string): boolean {
        return this.store().delete(this.keyFor(login, host));
    }

    /**
     * Rewrites `<dir>/domains.txt` from the stored hosts: temp file in the same directory, fsync, then rename,
     * so Squid never reads a partial list. The directory (not the file) is what the proxy mounts, which is
     * what keeps the rename visible inside the container.
     */
    materialize(login: string): Promise<string> {
        const tenant = this.normalizeLogin(login);
        const previous = this.writes.get(tenant) ?? Promise.resolve();
        const next = previous.catch(() => undefined).then(() => this.writeDomainsFile(login));
        this.writes.set(tenant, next);
        void next.then(() => undefined, () => undefined).then(() => {
            if (this.writes.get(tenant) === next) {
                this.writes.delete(tenant);
            }
        });
        return next;
    }

    protected async writeDomainsFile(login: string): Promise<string> {
        const directory = await this.ensureDirectory(login);
        const lines = [QAAP_TENANT_EGRESS_SENTINEL, ...this.list(login).map(entry => entry.host)];
        await this.replaceFile(directory, QAAP_TENANT_EGRESS_DOMAINS_FILE, `${lines.join('\n')}\n`);
        return directory;
    }

    /**
     * Replaces `<tenant directory>/<name>` with `content` the way every proxy file is written: temporary file in the same
     * directory, `fsync`, then `rename`, so Squid (or its auth helper) never reads a partial file. Calls for one tenant are
     * serialized with {@link materialize}. `name` is a fixed file name chosen by the control plane, never user input.
     */
    writeProxyFile(login: string, name: string, content: string): Promise<void> {
        if (!/^[a-z][a-z0-9.-]{1,40}$/.test(name)) {
            return Promise.reject(new Error('Invalid proxy file name.'));
        }
        const tenant = this.normalizeLogin(login);
        const previous = this.writes.get(tenant) ?? Promise.resolve();
        const next = previous.catch(() => undefined).then(async () => {
            await this.replaceFile(await this.ensureDirectory(login), name, content);
        });
        this.writes.set(tenant, next);
        void next.then(() => undefined, () => undefined).then(() => {
            if (this.writes.get(tenant) === next) {
                this.writes.delete(tenant);
            }
        });
        return next;
    }

    protected async replaceFile(directory: string, name: string, content: string): Promise<void> {
        const target = path.join(directory, name);
        const temporary = path.join(directory, `.${name}.${crypto.randomBytes(6).toString('hex')}.tmp`);
        const handle = await fs.promises.open(temporary, 'wx', 0o644);
        try {
            await handle.writeFile(content, 'utf8');
            await handle.sync();
        } finally {
            await handle.close();
        }
        try {
            await fs.promises.rename(temporary, target);
        } catch (error) {
            await fs.promises.rm(temporary, { force: true });
            throw error;
        }
    }

    /**
     * Creates the tenant's directory (world-readable, writable by the control plane only: Squid runs as an
     * unprivileged user inside the container) and seeds a sentinel-only `domains.txt` when none exists yet.
     */
    async ensureDirectory(login: string): Promise<string> {
        const directory = this.directoryFor(login);
        this.assertOutsideTenantWritableRoots(directory);
        await fs.promises.mkdir(directory, { recursive: true, mode: 0o755 });
        await fs.promises.chmod(this.egressRoot(), 0o755);
        await fs.promises.chmod(directory, 0o755);
        // The real path is what counts once the directory exists: a symlink must not lead into a tenant tree.
        this.assertOutsideTenantWritableRoots(await fs.promises.realpath(directory));
        // Squid parses every ACL file at start, so each must exist. The SSH listener's files (3129) are seeded closed:
        // sentinel-only lists and an htpasswd with nobody in it, until the SSH egress writer replaces them.
        const seeds: ReadonlyArray<readonly [string, string]> = [
            [QAAP_TENANT_EGRESS_DOMAINS_FILE, `${QAAP_TENANT_EGRESS_SENTINEL}\n`],
            [QAAP_REMOTE_SSH_EGRESS_HOSTS_FILE, `${QAAP_REMOTE_SSH_EGRESS_HOSTS_SENTINEL}\n`],
            [QAAP_REMOTE_SSH_EGRESS_IPS_FILE, `${QAAP_REMOTE_SSH_EGRESS_IPS_SENTINEL}\n`],
            [QAAP_REMOTE_SSH_EGRESS_PLATFORM_IPS_FILE, `${QAAP_REMOTE_SSH_EGRESS_PLATFORM_IPS_SENTINEL}\n`],
            [QAAP_REMOTE_SSH_EGRESS_HTPASSWD_FILE, ''],
        ];
        for (const [name, content] of seeds) {
            await fs.promises.writeFile(path.join(directory, name), content, { mode: 0o644, flag: 'wx' }).catch(error => {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                    throw error;
                }
            });
        }
        return directory;
    }

    /** Fails closed if the allowlist directory could be written from inside any tenant. */
    protected assertOutsideTenantWritableRoots(directory: string): void {
        const target = path.resolve(directory);
        const tenantRoots = [
            resolveQaapTenantConfigRoot(),
            resolveQaapReposRoot(),
            resolveQaapWorktreesRoot(),
            resolveQaapParallelRoot(),
        ];
        for (const root of tenantRoots) {
            for (const candidate of this.rootSpellings(root)) {
                const relative = path.relative(candidate, target);
                if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
                    throw new Error('The tenant egress allowlist directory must be outside every tenant-writable root.');
                }
            }
        }
    }

    protected rootSpellings(root: string): string[] {
        const resolved = path.resolve(root);
        try {
            return [resolved, fs.realpathSync(resolved)];
        } catch {
            return [resolved];
        }
    }

    protected tenantHash(login: string): string {
        return crypto.createHash('sha256').update(`tenant-egress-hosts\u0000${this.normalizeLogin(login)}`).digest('hex').slice(0, 16);
    }

    protected normalizeLogin(login: string): string {
        return tenantSegmentKey(login);
    }

    protected keyFor(login: string, host: string): string {
        return `${this.normalizeLogin(login)}/${host}`;
    }

    protected store(): QaapSqliteStore {
        return this.sqliteStore ??= new QaapSqliteStore({
            databasePath: resolveQaapSqlitePath(path.join(this.dataRoot(), 'tenant-egress-hosts.json')),
            namespace: 'tenant-egress-hosts',
        });
    }
}
