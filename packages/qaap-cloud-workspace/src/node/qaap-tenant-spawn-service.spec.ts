// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveQaapReposRoot, resolveTenantHome } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapTenantAgentStorageEnv } from './qaap-tenant-agent-storage-env';
import { QAAP_TENANT_AGENT_ACCESS_ENV, QAAP_TENANT_AGENT_ACCESS_GROUP } from './qaap-tenant-runtime';
import { QaapTenantSpawnService, type QaapTenantAccessCommandResult } from './qaap-tenant-spawn-service';
import { resolveTrustedSystemExecutable } from './qaap-trusted-executable';

// Sweep stamps default to the backend's ~/.qaap on a tenant backend: keep every test run off the real home.
let aclSweepStampRoot: string | undefined;
let savedAclSweepStampDir: string | undefined;
beforeEach(() => {
    savedAclSweepStampDir = process.env.QAAP_ACL_SWEEP_STAMP_DIR;
    aclSweepStampRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-acl-stamps-'));
    process.env.QAAP_ACL_SWEEP_STAMP_DIR = aclSweepStampRoot;
});
afterEach(() => {
    if (savedAclSweepStampDir === undefined) {
        delete process.env.QAAP_ACL_SWEEP_STAMP_DIR;
    } else {
        process.env.QAAP_ACL_SWEEP_STAMP_DIR = savedAclSweepStampDir;
    }
    if (aclSweepStampRoot) {
        fs.rmSync(aclSweepStampRoot, { recursive: true, force: true });
        aclSweepStampRoot = undefined;
    }
});

/** Resolves with the error a promise rejected with; fails when it resolved. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
    try {
        await promise;
    } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
    }
    throw new Error('expected the promise to reject');
}

/** The `-type` values of a find command, in order (one walk covers directories and files). */
function findTypes(args: readonly string[]): string[] {
    return args.flatMap((arg, index) => (arg === '-type' ? [args[index + 1]] : []));
}

interface LaunchCall { file: string; args: string[]; options: { uid?: number; gid?: number; env?: NodeJS.ProcessEnv; shell?: boolean } }

/**
 * Test double: captures the argv/options that would reach `child_process.spawn` without executing,
 * and lets each test pin the resolved identity + whether `setpriv` is "available".
 */
class TestTenantSpawnService extends QaapTenantSpawnService {
    readonly launches: LaunchCall[] = [];
    identity: { uid?: number; gid?: number } = {};
    setpriv = true;
    setprivPath = '/usr/bin/setpriv';
    prepared: string[] = [];
    container = false;
    linuxResourceLimits = false;
    systemdRun = false;
    /** Pinned so results do not depend on whether the test runner itself runs as root. */
    backendRoot = false;

    /** Storage roots the service tried to create (never touches the real filesystem in tests). */
    storagePrepared: string[] = [];

    override isContainerIsolationEnabled(): boolean {
        return this.container;
    }

    protected override ensureTenantAgentStorage(root: string): void {
        this.storagePrepared.push(root);
        this.preparedAgentStorageRoots.add(root);
    }

    /** Persistent HOME links the service requested (never touches the real filesystem in tests). */
    linkedHomes: Array<{ home: string; persistentHome: string; owner?: { uid: number; gid: number } }> = [];

    protected override linkPersistentTenantHome(home: string, persistentHome: string, owner?: { uid: number; gid: number }): void {
        this.linkedHomes.push({ home, persistentHome, ...(owner ? { owner } : {}) });
    }

    protected override isBackendRoot(): boolean {
        return this.backendRoot;
    }

    override resolveSpawnIdentity(cwd: string): { uid?: number; gid?: number } {
        // Exercise the production backend-mode guard instead of the pinned test identity for the
        // dedicated worker case below.
        if (/^(1|true)$/i.test(process.env.QAAP_TENANT_BACKEND_MODE?.trim() ?? '')) {
            return super.resolveSpawnIdentity(cwd);
        }
        return this.identity;
    }
    protected override isSetprivAvailable(): boolean {
        return this.setpriv;
    }
    protected override resolveSetprivExecutable(): string | undefined {
        return this.setpriv ? this.setprivPath : undefined;
    }
    protected override isLinuxResourceLimitPlatform(): boolean {
        return this.linuxResourceLimits;
    }
    protected override isSystemdRunAvailable(): boolean {
        return this.systemdRun;
    }
    override prepareTenantIsolation(cwd: string): void {
        this.prepared.push(cwd);
    }
    override enforceIsolationPolicy(): void {
        // exercised separately via evaluateAgentIsolationPolicy; keep the spawn tests hermetic
    }
    protected override launchProcess(file: string, args: string[], options: object): ChildProcess {
        this.launches.push({ file, args, options: options as LaunchCall['options'] });
        return {} as ChildProcess;
    }
}

class TestOwnershipRepairService extends QaapTenantSpawnService {
    readonly repairs: Array<{ cwd: string; uid: number; gid: number }> = [];
    repairSucceeds = true;

    protected override isBackendRoot(): boolean { return true; }
    override resolveSpawnIdentity(): { uid: number; gid: number } { return { uid: 20005, gid: 20006 }; }
    protected override assertTenantCwdInProduction(): void { /* test seam */ }
    protected override ensureTenantRootIsolated(): void { /* test seam */ }
    protected override ensureTenantIdentityProvisioned(): void { /* test seam */ }
    protected override applyTenantWorkingTreeOwnership(cwd: string, uid: number, gid: number): boolean {
        this.repairs.push({ cwd, uid, gid });
        return this.repairSucceeds;
    }
}

class TenantBackendAclTestService extends QaapTenantSpawnService {
    readonly commands: Array<{ file: string; args: readonly string[] }> = [];

    protected override isBackendRoot(): boolean { return true; }
    protected override runTenantAccessCommand(file: string, args: readonly string[]): QaapTenantAccessCommandResult {
        this.commands.push({ file, args });
        return { ok: true };
    }
    /** The recursive sweeps run through the same recorded command double, resolved on the next tick. */
    protected override runTenantAccessCommandAsync(file: string, args: readonly string[]): Promise<QaapTenantAccessCommandResult> {
        return Promise.resolve(this.runTenantAccessCommand(file, args));
    }
    /** Keeps the agent storage of the workspace gate off the real home; storage tests call ensureTenantAgentStorage. */
    protected override tenantAgentStorageEnv(): Record<string, string> {
        return {};
    }
    async settleStorageSweeps(): Promise<void> {
        await Promise.all([...this.tenantAgentStorageSweeps.values()]);
    }
}

/** Fails the `find` sweeps with a concrete cause, as a live harness that deletes files mid-sweep does. */
class FailingStorageSweepService extends TenantBackendAclTestService {
    /** When set, only `find` sweeps rooted at this directory fail; the others succeed. */
    failingSweepDir?: string;

    protected override runTenantAccessCommand(file: string, args: readonly string[]): QaapTenantAccessCommandResult {
        this.commands.push({ file, args });
        const failed = file === 'find' && (this.failingSweepDir === undefined || args[0] === this.failingSweepDir);
        return failed
            ? { ok: false, reason: 'find exit status 1: setfacl: /home/theia/.qaap/.qaap-agent-storage/cache/x.db: No such file or directory' }
            : { ok: true };
    }

    prepare(root: string): void {
        this.ensureTenantAgentStorage(root);
    }

    isPrepared(root: string): boolean {
        return this.preparedAgentStorageRoots.has(root);
    }
}

const reposRoot = resolveQaapReposRoot();
const tenantCwd = path.join(reposRoot, 'users', 'alice', 'octocat', 'hello');

describe('Qaap command output capture', () => {
    it('captures output and a failing exit status from a real shell command', async () => {
        class LocalSpawn extends QaapTenantSpawnService {
            override resolveSpawnIdentity(): {} { return {}; }
            protected override isSetprivAvailable(): boolean { return false; }
        }
        const service = new LocalSpawn();
        const child = service.spawn(`"${process.execPath}" -e "console.log('qaap-capture');process.exit(7)"`, {
            cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe']
        });
        let output = '';
        child.stdout?.on('data', chunk => { output += chunk; });
        const code = await new Promise<number | null>((resolve, reject) => {
            child.once('error', reject);
            child.once('close', resolve);
        });
        expect(output).to.contain('qaap-capture');
        expect(code).to.equal(7);
    });
});

describe('QaapTenantSpawnService.prepareTenantIsolation', () => {

    it('repairs the complete working tree once even when the root directory was already tenant-owned', () => {
        const svc = new TestOwnershipRepairService();
        svc.prepareTenantIsolation(tenantCwd);
        svc.prepareTenantIsolation(tenantCwd);
        expect(svc.repairs).to.deep.equal([{ cwd: tenantCwd, uid: 20005, gid: 20006 }]);
    });

    it('retries ownership repair after a failed chown', () => {
        const svc = new TestOwnershipRepairService();
        svc.repairSucceeds = false;
        svc.prepareTenantIsolation(tenantCwd);
        svc.repairSucceeds = true;
        svc.prepareTenantIsolation(tenantCwd);
        expect(svc.repairs).to.have.length(2);
    });
});

describe('QaapTenantSpawnService tenant backend workspace ACL', () => {

    const envKeys = [
        'QAAP_CLOUD_MODE', 'QAAP_TENANT_CONTAINER_ISOLATION', 'QAAP_TENANT_BACKEND_MODE',
        'QAAP_AGENT_UID', 'QAAP_AGENT_GID', 'QAAP_AGENT_UID_PER_USER', 'QAAP_REPOS_ROOT', 'QAAP_TENANT_CONFIG_ROOT',
    ] as const;
    const saved: Partial<Record<typeof envKeys[number], string | undefined>> = {};

    beforeEach(() => {
        for (const key of envKeys) {
            saved[key] = process.env[key];
        }
        process.env.QAAP_CLOUD_MODE = 'local';
        process.env.QAAP_TENANT_CONTAINER_ISOLATION = '0';
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_AGENT_UID = '1001';
        process.env.QAAP_AGENT_GID = '1001';
        process.env.QAAP_AGENT_UID_PER_USER = '0';
    });

    afterEach(() => {
        for (const key of envKeys) {
            const value = saved[key];
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });

    it('grants the non-root agent ACLs only inside its mounted login tree', () => {
        const reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-tenant-agent-acl-'));
        const tenantRoot = path.join(reposRoot, 'users', 'alice');
        const cwd = path.join(tenantRoot, 'octocat', 'hello');
        fs.mkdirSync(cwd, { recursive: true });
        process.env.QAAP_REPOS_ROOT = reposRoot;
        try {
            const service = new TenantBackendAclTestService();
            service.prepareTenantIsolation(cwd);
            service.prepareTenantIsolation(cwd);

            // The root grant, then one walk for directories and files (two walks doubled the cold-start cost).
            expect(service.commands).to.have.length(2);
            expect(service.commands[0]).to.deep.equal({
                file: 'setfacl',
                args: ['-m', 'u:1001:rwx,d:u:1001:rwx,d:u:0:rwx', tenantRoot],
            });
            expect(service.commands[1]?.args).to.include.members(['-uid', '0']);
            // Workspace directories also get a default entry for the backend, so agent-created children stay writable to it.
            expect(service.commands[1]?.args).to.include.members(['u:1001:rwx,d:u:1001:rwx,d:u:0:rwx', 'u:1001:rwX']);
            expect(findTypes(service.commands[1]!.args)).to.deep.equal(['d', 'f']);
            expect(service.commands.flatMap(command => command.args).join(' ')).not.to.include(path.join(reposRoot, 'users', 'bob'));
        } finally {
            fs.rmSync(reposRoot, { recursive: true, force: true });
        }
    });

    it('groups the find -o branches so -uid 0 and -cnewer guard both directories and files (real find check)', async function (): Promise<void> {
        if (process.platform === 'win32' || typeof process.getuid !== 'function') {
            this.skip();
        }
        const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-find-precedence-')));
        const subDir = path.join(tempDir, 'sub');
        const filePath = path.join(subDir, 'agent-owned.txt');
        fs.mkdirSync(subDir, { recursive: true });
        fs.writeFileSync(filePath, 'ok\n');

        /** Rewrites `-exec ... +` actions to `-print` and replaces `-uid 0` with `targetUid` while preserving exact grouping. */
        const rewriteForRealFind = (args: readonly string[], targetUid: number): string[] => {
            const out: string[] = [];
            for (let i = 0; i < args.length; i++) {
                if (args[i] === '-uid' && i + 1 < args.length) {
                    out.push('-uid', String(targetUid));
                    i++;
                } else if (args[i] === '-exec') {
                    // Collapse consecutive `-exec ... +` actions inside the same branch into one `-print`.
                    if (out[out.length - 1] !== '-print') {
                        out.push('-print');
                    }
                    while (i < args.length && args[i] !== '+') {
                        i++;
                    }
                } else {
                    out.push(args[i]);
                }
            }
            return out;
        };

        class CaptureBothTypesService extends TenantBackendAclTestService {
            async capture(dir: string): Promise<readonly string[]> {
                await this.sweepAgentAccessBothTypes(1001, dir);
                return this.commands.find(command => command.file === 'find')!.args;
            }
        }

        const savedAccess = process.env[QAAP_TENANT_AGENT_ACCESS_ENV];
        try {
            const currentUid = process.getuid();
            for (const mode of ['acl', QAAP_TENANT_AGENT_ACCESS_GROUP] as const) {
                if (mode === QAAP_TENANT_AGENT_ACCESS_GROUP) {
                    process.env[QAAP_TENANT_AGENT_ACCESS_ENV] = QAAP_TENANT_AGENT_ACCESS_GROUP;
                } else {
                    delete process.env[QAAP_TENANT_AGENT_ACCESS_ENV];
                }
                const args = await new CaptureBothTypesService().capture(tempDir);
                const afterUid = args.slice(args.indexOf('-uid') + 2);
                expect(afterUid[0], `${mode}: outer opening paren`).to.equal('(');
                expect(afterUid[afterUid.length - 1], `${mode}: outer closing paren`).to.equal(')');

                const nonMatching = spawnSync('find', rewriteForRealFind(args, currentUid + 1), { encoding: 'utf8' });
                expect(nonMatching.status, `${mode} non-matching stderr: ${nonMatching.stderr}`).to.equal(0);
                expect(nonMatching.stdout.trim(), `${mode}: agent-owned file must not match -uid 0`).to.equal('');

                const matching = spawnSync('find', rewriteForRealFind(args, currentUid), { encoding: 'utf8' });
                expect(matching.status, `${mode} matching stderr: ${matching.stderr}`).to.equal(0);
                const lines = matching.stdout.trim().split(/\r?\n/).filter(Boolean);
                expect(lines, `${mode}: root-owned dir and file must both match`).to.include.members([subDir, filePath]);
            }
        } finally {
            if (savedAccess === undefined) {
                delete process.env[QAAP_TENANT_AGENT_ACCESS_ENV];
            } else {
                process.env[QAAP_TENANT_AGENT_ACCESS_ENV] = savedAccess;
            }
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('re-grants the dropped agent uid on harness state written while agents ran as root', async () => {
        class StorageAclTestService extends TenantBackendAclTestService {
            grant(configRoot: string, root: string, uid: number): void {
                this.grantTenantAgentStorageAccess(configRoot, root, uid);
            }
        }
        const service = new StorageAclTestService();
        const root = '/home/theia/.qaap/.qaap-agent-storage';
        service.grant('/home/theia/.qaap', root, 1001);
        await service.settleStorageSweeps();

        const finds = service.commands.filter(command => command.file === 'find');
        // Existing root-owned dirs and files (opencode.db, opencode.log) under cache and data, and the
        // root-owned CLI state (.codex, .claude, ...) under home that the sign-in links point to.
        expect(finds).to.have.length(3);
        for (const dir of [`${root}/cache`, `${root}/data`, QaapTenantAgentStorageEnv.homeDir(root)]) {
            const forDir = finds.filter(command => command.args[0] === dir);
            expect(forDir).to.have.length(1);
            expect(findTypes(forDir[0]!.args)).to.deep.equal(['d', 'f']);
            expect(forDir[0]?.args).to.include.members(['-uid', '0', 'u:1001:rwx,d:u:1001:rwx', 'u:1001:rwX']);
        }
        // The backend default entry is for the workspace only: the IDE never edits harness state, read as the agent.
        expect(service.commands.flatMap(command => command.args).some(arg => arg.includes('d:u:0:'))).to.equal(false);
    });

    it('attempts the agent storage grant once per root and logs its concrete cause once per directory', async () => {
        const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agent-storage-'));
        process.env.QAAP_AGENT_UID = '1001';
        process.env.QAAP_TENANT_CONFIG_ROOT = storageRoot;
        const savedWarn = console.warn;
        const warnings: string[] = [];
        console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
        try {
            const service = new FailingStorageSweepService();
            for (let attempt = 0; attempt < 5; attempt++) {
                service.prepare(storageRoot);
            }
            await service.settleStorageSweeps();
            // One failing dirs sweep per cache, data and home; the files sweep is skipped after a failure.
            expect(service.commands.filter(command => command.file === 'find')).to.have.length(3);
            expect(warnings).to.have.length(3);
            expect(warnings[0]).to.include('may not reach existing harness state').and.to.include('No such file or directory');
        } finally {
            console.warn = savedWarn;
            fs.rmSync(storageRoot, { recursive: true, force: true });
        }
    });

    it('keeps sweeping the home directory when the cache sweep fails', async () => {
        const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agent-storage-'));
        process.env.QAAP_AGENT_UID = '1001';
        process.env.QAAP_TENANT_CONFIG_ROOT = storageRoot;
        const savedWarn = console.warn;
        const warnings: string[] = [];
        console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
        try {
            const service = new FailingStorageSweepService();
            service.failingSweepDir = QaapTenantAgentStorageEnv.cacheDir(storageRoot);
            service.prepare(storageRoot);
            await service.settleStorageSweeps();
            const finds = service.commands.filter(command => command.file === 'find');
            const homeDir = QaapTenantAgentStorageEnv.homeDir(storageRoot);
            // The cache failure skips only its own file sweep; data and home are still repaired.
            expect(finds.filter(command => command.args[0] === homeDir).map(command => findTypes(command.args)))
                .to.deep.equal([['d', 'f']]);
            expect(finds.filter(command => command.args[0] === QaapTenantAgentStorageEnv.dataDir(storageRoot))).to.have.length(1);
            expect(warnings).to.have.length(1);
            expect(warnings[0]).to.include(QaapTenantAgentStorageEnv.cacheDir(storageRoot));
            expect(service.isPrepared(storageRoot)).to.equal(true);
        } finally {
            console.warn = savedWarn;
            fs.rmSync(storageRoot, { recursive: true, force: true });
        }
    });

    it('prepares the storage root even when the harness-state sweep fails, so sign-in links are still created', async () => {
        const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-agent-storage-'));
        process.env.QAAP_AGENT_UID = '1001';
        process.env.QAAP_TENANT_CONFIG_ROOT = storageRoot;
        const savedWarn = console.warn;
        console.warn = () => undefined;
        try {
            const service = new FailingStorageSweepService();
            service.prepare(storageRoot);
            await service.settleStorageSweeps();
            expect(service.isPrepared(storageRoot)).to.equal(true);
            // The fail-closed ACLs on the root, the config dir and the storage children still ran.
            expect(service.commands.filter(command => command.file === 'setfacl')).to.have.length(3);
        } finally {
            console.warn = savedWarn;
            fs.rmSync(storageRoot, { recursive: true, force: true });
        }
    });

    it('grants the agent uid an ACL on a HOME entry it cannot chown, with a default ACL on directories', () => {
        class HomeGrantService extends TenantBackendAclTestService {
            grant(entry: string, uid: number, directory: boolean): void {
                this.grantTenantEntryAccess(entry, uid, directory);
            }
        }
        const service = new HomeGrantService();
        service.grant('/tmp/qaap-home/.codex', 1001, true);
        service.grant('/tmp/qaap-home/.claude.json', 1001, false);

        expect(service.commands).to.deep.equal([
            { file: 'setfacl', args: ['-m', 'u:1001:rwx,d:u:1001:rwx', '/tmp/qaap-home/.codex'] },
            { file: 'setfacl', args: ['-m', 'u:1001:rw', '/tmp/qaap-home/.claude.json'] },
        ]);
    });

    describe('shared group access under gVisor, which has no POSIX ACLs on host files', () => {
        class GroupAccessService extends TenantBackendAclTestService {
            grant(entry: string, uid: number, directory: boolean): void {
                this.grantTenantEntryAccess(entry, uid, directory);
            }
            sweep(uid: number, type: 'd' | 'f', dir: string): void {
                this.sweepAgentAccess(uid, type, dir);
            }
            storage(configRoot: string, root: string, uid: number): void {
                this.grantTenantAgentStorageAccess(configRoot, root, uid);
            }
        }

        beforeEach(() => {
            process.env.QAAP_TENANT_AGENT_ACCESS = 'group';
            process.env.QAAP_AGENT_GID = '1001';
        });
        afterEach(() => {
            delete process.env.QAAP_TENANT_AGENT_ACCESS;
            delete process.env.QAAP_AGENT_GID;
        });

        it('never calls setfacl, and never follows a link when changing the group', () => {
            const service = new GroupAccessService();
            service.grant('/tmp/qaap-home/.codex', 1001, true);
            service.grant('/tmp/qaap-home/.claude.json', 1001, false);
            expect(service.commands).to.deep.equal([
                { file: 'chgrp', args: ['-h', '1001', '/tmp/qaap-home/.codex'] },
                { file: 'chmod', args: ['g+rwxs', '/tmp/qaap-home/.codex'] },
                { file: 'chgrp', args: ['-h', '1001', '/tmp/qaap-home/.claude.json'] },
                { file: 'chmod', args: ['g+rw', '/tmp/qaap-home/.claude.json'] },
            ]);
        });

        it('sweeps only real directories and files that the backend owns, without crossing mounts', () => {
            const service = new GroupAccessService();
            service.sweep(1001, 'd', '/w');
            service.sweep(1001, 'f', '/w');
            expect(service.commands[0]).to.deep.equal({ file: 'find', args: ['/w', '-xdev', '-uid', '0', '-type', 'd', '-exec', 'chgrp', '-h', '1001', '{}', '+', '-exec', 'chmod', 'g+rwxs', '{}', '+'] });
            expect(service.commands[1]).to.deep.equal({ file: 'find', args: ['/w', '-xdev', '-uid', '0', '-type', 'f', '-exec', 'chgrp', '-h', '1001', '{}', '+', '-exec', 'chmod', 'g+rwX', '{}', '+'] });
        });

        it('lets the agent only pass through the config root, without setgid or listing, so backend files there stay out of its group', () => {
            const service = new GroupAccessService();
            service.storage('/home/theia/.qaap', '/home/theia/.qaap/.qaap-agent-storage', 1001);
            expect(service.commands.slice(0, 2)).to.deep.equal([
                { file: 'chgrp', args: ['-h', '1001', '/home/theia/.qaap'] },
                { file: 'chmod', args: ['g=x', '/home/theia/.qaap'] },
            ]);
            expect(service.commands.filter(command => command.file === 'setfacl')).to.deep.equal([]);
        });

        it('falls back to the agent uid when no agent gid is set', () => {
            delete process.env.QAAP_AGENT_GID;
            const service = new GroupAccessService();
            service.grant('/x', 1234, false);
            expect(service.commands[0].args).to.deep.equal(['-h', '1234', '/x']);
        });
    });

    describe('sweep of agent-owned private subtrees the backend cannot read', () => {
        type SweepType = 'd' | 'f';
        class SweepFailureService extends TenantBackendAclTestService {
            clock = 1_000_000;
            failures: Partial<Record<SweepType, QaapTenantAccessCommandResult>> = {};
            protected override now(): number {
                return this.clock;
            }
            protected override runTenantAccessCommand(file: string, args: readonly string[]): QaapTenantAccessCommandResult {
                this.commands.push({ file, args });
                if (file === 'find') {
                    const type = args[args.indexOf('-type') + 1] as SweepType;
                    return this.failures[type] ?? { ok: true };
                }
                return { ok: true };
            }
            /** The asynchronous gate every agent spawn awaits. */
            prepare(cwd: string): Promise<void> {
                return this.prepareTenantIsolationAsync(cwd);
            }
        }

        const permissionDenied: QaapTenantAccessCommandResult = {
            ok: false,
            reason: 'find exit status 1: find: \'/t/alice/octocat/.t3\': Permission denied',
            stderr: ['find: \'/t/alice/octocat/.t3\': Permission denied'],
        };
        let reposRoot: string;
        let cwd: string;
        let savedWarn: typeof console.warn;

        beforeEach(() => {
            reposRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-sweep-denied-')));
            cwd = path.join(reposRoot, 'users', 'alice', 'octocat', 'hello');
            fs.mkdirSync(cwd, { recursive: true });
            process.env.QAAP_REPOS_ROOT = reposRoot;
            savedWarn = console.warn;
        });

        afterEach(() => {
            console.warn = savedWarn;
            fs.rmSync(reposRoot, { recursive: true, force: true });
        });

        it('treats permission-denied-only find diagnostics as success, warns once and marks the root prepared', async () => {
            const warnings: string[] = [];
            console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
            const service = new SweepFailureService();
            service.failures.d = permissionDenied;
            await service.prepare(cwd);
            expect(warnings).to.have.length(1);
            expect(warnings[0]).to.include('skipped 1 unreadable agent-owned path(s)').and.to.include('/t/alice/octocat/.t3');
            const after = service.commands.length;
            await service.prepare(cwd);
            expect(service.commands.length).to.equal(after);
        });

        it('sweeps only what changed since the last complete sweep after a restart, and the whole tree before one', async () => {
            const first = new SweepFailureService();
            await first.prepare(cwd);
            const firstFinds = first.commands.filter(command => command.file === 'find');
            expect(firstFinds).to.have.length(1);
            expect(firstFinds.every(command => !command.args.includes('-cnewer'))).to.equal(true);
            // A new backend process (container restart) prepares the same root again.
            const second = new SweepFailureService();
            await second.prepare(cwd);
            const secondFinds = second.commands.filter(command => command.file === 'find');
            expect(secondFinds).to.have.length(1);
            for (const command of secondFinds) {
                const stamp = command.args[command.args.indexOf('-cnewer') + 1];
                expect(command.args).to.include('-cnewer');
                expect(stamp.startsWith(aclSweepStampRoot!)).to.equal(true);
                expect(fs.existsSync(stamp)).to.equal(true);
            }
        });

        it('walks the whole tree once when only a stamp of the sweep without the backend default entry exists', async () => {
            class StampService extends SweepFailureService {
                stampOf(uid: number, dir: string, backendInherits: boolean): string | undefined {
                    return this.aclSweepStampPath(uid, dir, backendInherits);
                }
            }
            const tenantRoot = path.join(reposRoot, 'users', 'alice');
            const legacy = new StampService();
            const oldStamp = legacy.stampOf(1001, tenantRoot, false)!;
            const newStamp = legacy.stampOf(1001, tenantRoot, true)!;
            expect(newStamp).not.to.equal(oldStamp);
            // A stamp the previous release wrote after its last complete sweep.
            fs.writeFileSync(oldStamp, 'old\n');
            await legacy.prepare(cwd);
            expect(legacy.commands.filter(command => command.file === 'find').some(command => command.args.includes('-cnewer'))).to.equal(false);
            const next = new StampService();
            await next.prepare(cwd);
            const find = next.commands.find(command => command.file === 'find')!;
            expect(find.args[find.args.indexOf('-cnewer') + 1]).to.equal(newStamp);
        });

        it('records no stamp after a failed sweep, so the next attempt sweeps the whole tree', async () => {
            const failing = new SweepFailureService();
            failing.failures.d = { ok: false, reason: 'find exit status 2: boom', stderr: ['find: boom'] };
            expect((await rejectionOf(failing.prepare(cwd))).message).to.include('Could not prepare tenant workspace directories');
            const retry = new SweepFailureService();
            await retry.prepare(cwd);
            expect(retry.commands.filter(command => command.file === 'find').some(command => command.args.includes('-cnewer'))).to.equal(false);
        });

        it('keeps stamps off when QAAP_ACL_SWEEP_STAMP_DIR is off', async () => {
            process.env.QAAP_ACL_SWEEP_STAMP_DIR = 'off';
            await new SweepFailureService().prepare(cwd);
            const again = new SweepFailureService();
            await again.prepare(cwd);
            expect(again.commands.filter(command => command.file === 'find').some(command => command.args.includes('-cnewer'))).to.equal(false);
        });

        it('keeps any other diagnostic in the sweep fatal, even next to permission-denied lines', async () => {
            const service = new SweepFailureService();
            service.failures.d = {
                ok: false,
                reason: 'find exit status 1: setfacl: /t/alice/x: Operation not permitted',
                stderr: ['find: \'/t/alice/octocat/.t3\': Permission denied', 'setfacl: /t/alice/x: Operation not permitted'],
            };
            expect((await rejectionOf(service.prepare(cwd))).message).to.include('Could not prepare tenant workspace directories for agent uid 1001');
        });

        it('replays a real sweep failure for 60 seconds, to synchronous callers too, then runs the sweep again', async () => {
            const service = new SweepFailureService();
            service.failures.d = { ok: false, reason: 'find exit status 2: boom', stderr: ['find: boom'] };
            expect((await rejectionOf(service.prepare(cwd))).message).to.include('Could not prepare tenant workspace directories');
            const afterFirst = service.commands.length;

            service.clock += 59_000;
            service.failures.d = undefined;
            expect((await rejectionOf(service.prepare(cwd))).message).to.include('Could not prepare tenant workspace directories');
            expect(() => service.prepareTenantIsolation(cwd)).to.throw('Could not prepare tenant workspace directories');
            expect(service.commands.length).to.equal(afterFirst);

            service.clock += 2_000;
            await service.prepare(cwd);
            expect(service.commands.length).to.be.greaterThan(afterFirst);
        });
    });

    it('sweeps the whole tenant worktrees root for a delegated child worktree and tolerates a 0700 agent dir inside it', async () => {
        class WorktreeSweepService extends TenantBackendAclTestService {
            sweptRoots: string[] = [];
            protected override runTenantAccessCommand(file: string, args: readonly string[]): QaapTenantAccessCommandResult {
                this.commands.push({ file, args });
                if (file === 'find') {
                    this.sweptRoots.push(String(args[0]));
                    return {
                        ok: false,
                        reason: 'find exit status 1',
                        stderr: [`find: '${String(args[0])}/child-wt/.agent-private': Permission denied`],
                    };
                }
                return { ok: true };
            }
            prepare(cwd: string): Promise<void> {
                return this.prepareTenantIsolationAsync(cwd);
            }
        }
        const segment = `alice-sweep-${process.pid}`;
        const tenantWorktrees = path.join(os.tmpdir(), 'qaap-worktrees', segment);
        const child = path.join(tenantWorktrees, 'child-wt');
        const savedWarn = console.warn;
        const warnings: string[] = [];
        fs.mkdirSync(child, { recursive: true });
        console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
        try {
            const service = new WorktreeSweepService();
            await service.prepare(child);
            expect(service.sweptRoots.every(root => root === tenantWorktrees)).to.equal(true);
            expect(warnings.join('\n')).to.include('.agent-private');
            const after = service.commands.length;
            await service.prepare(child);
            expect(service.commands.length).to.equal(after);
        } finally {
            console.warn = savedWarn;
            fs.rmSync(tenantWorktrees, { recursive: true, force: true });
        }
    });

    it('fails the HOME grant with the setfacl reason so the link reports it', () => {
        class RefusingAclService extends TenantBackendAclTestService {
            protected override runTenantAccessCommand(file: string, args: readonly string[]): { ok: boolean; reason?: string } {
                this.commands.push({ file, args });
                return { ok: false, reason: 'setfacl: Operation not supported' };
            }

            grant(entry: string): void {
                this.grantTenantEntryAccess(entry, 1001, true);
            }
        }
        const service = new RefusingAclService();
        expect(() => service.grant('/tmp/qaap-home/.codex'))
            .to.throw('Could not grant agent uid 1001 access to /tmp/qaap-home/.codex (setfacl: Operation not supported).');
    });

    it('reports the exit status and first stderr line of a failed access command', () => {
        class RawRunService extends QaapTenantSpawnService {
            run(file: string, args: readonly string[]): { ok: boolean; reason?: string } {
                return this.runTenantAccessCommand(file, args);
            }
        }
        const result = new RawRunService().run(process.execPath, ['-e', 'process.stderr.write("setfacl: boom\\n"); process.exit(3)']);
        expect(result.ok).to.equal(false);
        expect(result.reason).to.include('exit status 3').and.to.include('setfacl: boom');
    });

    it('runs an access command in a child process with the same result shape as the synchronous one', async () => {
        class RawAsyncRunService extends QaapTenantSpawnService {
            run(file: string, args: readonly string[]): Promise<QaapTenantAccessCommandResult> {
                return this.runTenantAccessCommandAsync(file, args);
            }
        }
        const service = new RawAsyncRunService();
        const failed = await service.run(process.execPath, ['-e', 'process.stderr.write("find: \'/x\': Permission denied\\n"); process.exit(1)']);
        expect(failed).to.deep.equal({
            ok: false,
            reason: `${process.execPath} exit status 1: find: '/x': Permission denied`,
            stderr: ['find: \'/x\': Permission denied'],
        });
        expect(await service.run(process.execPath, ['-e', 'process.exit(0)'])).to.deep.equal({ ok: true });
        const missing = await service.run(path.join(os.tmpdir(), `qaap-no-such-binary-${process.pid}`), []);
        expect(missing.ok).to.equal(false);
        expect(missing.reason).to.include('ENOENT');
        expect(missing.stderr).to.equal(undefined);
    });

    describe('recursive sweep off the event loop', () => {
        /** Every recursive sweep stays pending until the test settles it. */
        class DeferredSweepService extends TenantBackendAclTestService {
            readonly pendingSweeps: Array<(result: QaapTenantAccessCommandResult) => void> = [];
            protected override runTenantAccessCommandAsync(file: string, args: readonly string[]): Promise<QaapTenantAccessCommandResult> {
                this.commands.push({ file, args });
                return new Promise(resolve => this.pendingSweeps.push(resolve));
            }
            finds(): Array<{ file: string; args: readonly string[] }> {
                return this.commands.filter(command => command.file === 'find');
            }
            isPrepared(root: string): boolean {
                return this.preparedTenantBackendAgentRoots.has(root);
            }
            addStorageSweep(sweep: Promise<void>): void {
                this.tenantAgentStorageSweeps.set('test-storage', sweep);
            }
            prewarm(): void {
                this.prewarmTenantBackendAgentAccess();
            }
        }

        let reposRoot: string;
        let tenantRoot: string;
        let cwd: string;

        beforeEach(() => {
            reposRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-sweep-async-')));
            tenantRoot = path.join(reposRoot, 'users', 'alice');
            cwd = path.join(tenantRoot, 'octocat', 'hello');
            fs.mkdirSync(cwd, { recursive: true });
            process.env.QAAP_REPOS_ROOT = reposRoot;
        });

        afterEach(() => {
            delete process.env.QAAP_TENANT_LOGIN;
            fs.rmSync(reposRoot, { recursive: true, force: true });
        });

        const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

        it('lets a synchronous caller proceed after the direct root grant while the sweep runs, without a second walk', () => {
            const service = new DeferredSweepService();
            service.prepareTenantIsolation(cwd);
            service.prepareTenantIsolation(cwd);
            expect(service.commands[0]).to.deep.equal({ file: 'setfacl', args: ['-m', 'u:1001:rwx,d:u:1001:rwx,d:u:0:rwx', tenantRoot] });
            expect(service.finds()).to.have.length(1);
            expect(service.commands).to.have.length(2);
            expect(service.isPrepared(tenantRoot)).to.equal(false);
        });

        it('holds the asynchronous spawn gate until the sweep completed, sharing one walk between callers', async () => {
            const service = new DeferredSweepService();
            let settled = 0;
            const first = service.prepareTenantIsolationAsync(cwd).then(() => { settled++; });
            const second = service.prepareTenantIsolationAsync(path.join(tenantRoot, 'octocat')).then(() => { settled++; });
            service.prepareTenantIsolation(cwd);
            await flush();
            expect(settled).to.equal(0);
            expect(service.finds()).to.have.length(1);
            service.pendingSweeps[0]({ ok: true });
            await Promise.all([first, second]);
            expect(settled).to.equal(2);
            expect(service.isPrepared(tenantRoot)).to.equal(true);
            expect(fs.readdirSync(aclSweepStampRoot!)).to.have.length(1);
        });

        it('fails the waiting agent spawn with the fatal sweep error and replays it to later synchronous callers', async () => {
            const service = new DeferredSweepService();
            const gate = service.prepareTenantIsolationAsync(cwd);
            service.prepareTenantIsolation(cwd);
            await flush();
            service.pendingSweeps[0]({ ok: false, reason: 'find exit status 1: setfacl: /x: Operation not permitted', stderr: ['setfacl: /x: Operation not permitted'] });
            expect((await rejectionOf(gate)).message).to.include('Could not prepare tenant workspace directories for agent uid 1001');
            expect(() => service.prepareTenantIsolation(cwd)).to.throw('Could not prepare tenant workspace directories');
            expect(fs.readdirSync(aclSweepStampRoot!)).to.have.length(0);
            expect(service.finds()).to.have.length(1);
        });

        it('fails right away, and remembers it, when the direct root grant fails', async () => {
            class RefusingRootGrantService extends DeferredSweepService {
                protected override runTenantAccessCommand(file: string, args: readonly string[]): QaapTenantAccessCommandResult {
                    this.commands.push({ file, args });
                    return { ok: false, reason: 'setfacl: Operation not supported' };
                }
            }
            const service = new RefusingRootGrantService();
            expect(() => service.prepareTenantIsolation(cwd)).to.throw('Could not grant the non-root agent access to its tenant workspace');
            expect((await rejectionOf(service.prepareTenantIsolationAsync(cwd))).message).to.include('install the acl package');
            expect(service.finds()).to.have.length(0);
            expect(service.commands).to.have.length(1);
        });

        it('also waits for the harness-state sweeps of the agent storage before an agent spawn', async () => {
            const service = new DeferredSweepService();
            let releaseStorage!: () => void;
            service.addStorageSweep(new Promise<void>(resolve => { releaseStorage = resolve; }));
            let settled = false;
            const gate = service.whenTenantAgentAccessReady(cwd).then(() => { settled = true; });
            await flush();
            service.pendingSweeps[0]({ ok: true });
            await flush();
            expect(settled).to.equal(false);
            releaseStorage();
            await gate;
            expect(settled).to.equal(true);
        });

        it('starts the tenant workspace sweep as soon as a root tenant backend constructs the service', async () => {
            process.env.QAAP_TENANT_LOGIN = 'alice';
            const service = new DeferredSweepService();
            service.prewarm();
            expect(service.commands[0]).to.deep.equal({ file: 'setfacl', args: ['-m', 'u:1001:rwx,d:u:1001:rwx,d:u:0:rwx', tenantRoot] });
            // The repos root first; the tenant worktrees root too when it exists on this machine.
            expect(service.finds()[0].args[0]).to.equal(tenantRoot);
            const walks = service.finds().length;
            service.pendingSweeps.forEach(settle => settle({ ok: true }));
            await flush();
            expect(service.isPrepared(tenantRoot)).to.equal(true);
            // The first agent spawn then finds the root prepared and walks nothing.
            await service.prepareTenantIsolationAsync(cwd);
            expect(service.finds()).to.have.length(walks);
        });

        it('sweeps in group mode under gVisor through the same asynchronous walk', async () => {
            process.env.QAAP_TENANT_AGENT_ACCESS = 'group';
            try {
                const service = new DeferredSweepService();
                const gate = service.prepareTenantIsolationAsync(cwd);
                await flush();
                expect(service.commands[0]).to.deep.equal({ file: 'chgrp', args: ['-h', '1001', tenantRoot] });
                expect(service.commands[1]).to.deep.equal({ file: 'chmod', args: ['g+rwxs', tenantRoot] });
                const find = service.finds()[0];
                expect(find.args).to.include.members(['chgrp', 'g+rwxs', 'g+rwX']);
                expect(find.args).not.to.include('setfacl');
                service.pendingSweeps[0]({ ok: true });
                await gate;
            } finally {
                delete process.env.QAAP_TENANT_AGENT_ACCESS;
            }
        });
    });

    describe('repair of the backend access to agent-created entries, run as the agent uid', () => {
        const setprivPath = '/usr/bin/setpriv';
        interface RepairCall { args: readonly string[]; options: { env?: NodeJS.ProcessEnv; cwd?: string } }

        class RepairTestService extends TenantBackendAclTestService {
            readonly repairs: RepairCall[] = [];
            backendRoot = true;
            repairResponder: () => Promise<QaapTenantAccessCommandResult> = () => Promise.resolve({ ok: true });
            protected override isBackendRoot(): boolean { return this.backendRoot; }
            protected override isSetprivAvailable(): boolean { return true; }
            protected override resolveSetprivExecutable(): string | undefined { return setprivPath; }
            protected override runTenantAccessCommandAsync(
                file: string,
                args: readonly string[],
                options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
            ): Promise<QaapTenantAccessCommandResult> {
                this.commands.push({ file, args });
                if (file === setprivPath) {
                    this.repairs.push({ args, options });
                    return this.repairResponder();
                }
                return Promise.resolve({ ok: true });
            }
            isFailed(root: string): boolean {
                return this.failedTenantBackendAgentRoots.has(root);
            }
            prewarm(): void {
                this.prewarmTenantBackendAgentAccess();
            }
        }

        /** The `find` argv inside the dropped command (after setpriv and the self-enforced deadline). */
        const findArgsOf = (call: RepairCall): string[] => [...call.args.slice(call.args.indexOf('find') + 1)];
        const flush = async (): Promise<void> => {
            for (let i = 0; i < 5; i++) {
                await new Promise(resolve => setImmediate(resolve));
            }
        };

        let repairRoot: string;
        let tenantRoot: string;
        let cwd: string;
        let savedWarn: typeof console.warn;
        let warnings: string[];
        const savedSecret = process.env.QAAP_TENANT_BACKEND_SECRET;

        beforeEach(() => {
            repairRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-backend-repair-')));
            tenantRoot = path.join(repairRoot, 'users', 'alice');
            cwd = path.join(tenantRoot, 'octocat', 'hello');
            fs.mkdirSync(cwd, { recursive: true });
            process.env.QAAP_REPOS_ROOT = repairRoot;
            process.env.QAAP_TENANT_BACKEND_SECRET = 'tenant-secret-never-for-the-agent';
            savedWarn = console.warn;
            warnings = [];
            console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
        });

        afterEach(() => {
            console.warn = savedWarn;
            delete process.env.QAAP_TENANT_LOGIN;
            delete process.env[QAAP_TENANT_AGENT_ACCESS_ENV];
            if (savedSecret === undefined) {
                delete process.env.QAAP_TENANT_BACKEND_SECRET;
            } else {
                process.env.QAAP_TENANT_BACKEND_SECRET = savedSecret;
            }
            fs.rmSync(repairRoot, { recursive: true, force: true });
        });

        it('drops to the agent uid and grants the backend uid on agent-owned directories and files, in grouped find branches', async () => {
            const service = new RepairTestService();
            await service.repairBackendAccessToAgentEntries(cwd);
            expect(service.repairs).to.have.length(1);
            const call = service.repairs[0];
            expect(call.args.slice(0, 6)).to.deep.equal(['--reuid', '1001', '--regid', '1001', '--clear-groups', '--']);
            expect(findArgsOf(call)).to.deep.equal([
                cwd, '-xdev', '-uid', '1001',
                '(', '(', '-type', 'd', '-exec', 'setfacl', '-m', 'u:0:rwx,d:u:0:rwx', '{}', '+', ')',
                '-o', '(', '-type', 'f', '-exec', 'setfacl', '-m', 'u:0:rwX', '{}', '+', ')', ')',
            ]);
            expect(warnings).to.deep.equal([]);
        });

        it('runs with a fixed PATH and LC_ALL=C only, so no backend secret reaches a process the agent uid can inspect', async () => {
            const service = new RepairTestService();
            await service.repairBackendAccessToAgentEntries(cwd);
            const { options } = service.repairs[0];
            expect(options.env).to.deep.equal({ PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' });
            expect(JSON.stringify(options.env)).not.to.include('tenant-secret-never-for-the-agent');
            expect(options.cwd).to.equal('/');
        });

        it('looks only at entries changed since the last complete repair started, by -newerct @epoch and never -cnewer', async () => {
            const before = Math.floor(Date.now() / 1000);
            await new RepairTestService().repairBackendAccessToAgentEntries(cwd);
            // A new backend process (container restart) repairs the same directory again.
            const next = new RepairTestService();
            await next.repairBackendAccessToAgentEntries(cwd);
            const args = findArgsOf(next.repairs[0]);
            expect(args).not.to.include('-cnewer');
            const since = args[args.indexOf('-newerct') + 1];
            expect(since).to.match(/^@\d+$/);
            const epoch = Number(since.slice(1));
            expect(epoch).to.be.at.most(Math.floor(Date.now() / 1000));
            expect(epoch).to.be.at.least(before - 3);
            // The test before -newerct guards both branches.
            expect(args.indexOf('-newerct')).to.be.lessThan(args.indexOf('('));
        });

        it('never holds the agent spawn gate: prepareTenantIsolationAsync resolves while a repair never ends, and repeats share one walk', async () => {
            const service = new RepairTestService();
            service.repairResponder = () => new Promise<QaapTenantAccessCommandResult>(() => undefined);
            const first = service.repairBackendAccessToAgentEntries(cwd);
            const second = service.repairBackendAccessToAgentEntries(cwd);
            expect(second).to.equal(first);
            await service.prepareTenantIsolationAsync(cwd);
            service.prepareTenantIsolation(cwd);
            expect(service.repairs).to.have.length(1);
        });

        it('only warns when the repair fails: no stamp, no replayed workspace failure, spawns still prepare', async () => {
            const service = new RepairTestService();
            service.repairResponder = () => Promise.resolve({
                ok: false,
                reason: 'setfacl exit status 1: setfacl: x: Operation not permitted',
                stderr: ['setfacl: x: Operation not permitted'],
            });
            await service.repairBackendAccessToAgentEntries(cwd);
            expect(warnings).to.have.length(1);
            expect(warnings[0]).to.include('could not give the tenant backend access to agent-created entries').and.to.include('Operation not permitted');
            expect(service.isFailed(tenantRoot)).to.equal(false);
            expect(() => service.prepareTenantIsolation(cwd)).not.to.throw();
            await service.prepareTenantIsolationAsync(cwd);
            service.repairResponder = () => Promise.resolve({ ok: true });
            await service.repairBackendAccessToAgentEntries(cwd);
            expect(findArgsOf(service.repairs[1])).not.to.include('-newerct');
        });

        it('tolerates directories the agent cannot read, like the backend sweep', async () => {
            const service = new RepairTestService();
            service.repairResponder = () => Promise.resolve({ ok: false, reason: 'find exit status 1', stderr: [`find: '${cwd}/private': Permission denied`] });
            await service.repairBackendAccessToAgentEntries(cwd);
            expect(warnings).to.deep.equal([]);
            await service.repairBackendAccessToAgentEntries(cwd);
            expect(findArgsOf(service.repairs[1])).to.include('-newerct');
        });

        it('is a no-op under gVisor group access, on a non-root backend, outside a tenant backend and outside a tenant tree', async () => {
            process.env[QAAP_TENANT_AGENT_ACCESS_ENV] = QAAP_TENANT_AGENT_ACCESS_GROUP;
            const group = new RepairTestService();
            await group.repairBackendAccessToAgentEntries(cwd);
            expect(group.repairs).to.deep.equal([]);
            delete process.env[QAAP_TENANT_AGENT_ACCESS_ENV];

            const nonRoot = new RepairTestService();
            nonRoot.backendRoot = false;
            await nonRoot.repairBackendAccessToAgentEntries(cwd);
            expect(nonRoot.repairs).to.deep.equal([]);

            const outsideTree = new RepairTestService();
            await outsideTree.repairBackendAccessToAgentEntries(repairRoot);
            expect(outsideTree.repairs).to.deep.equal([]);

            process.env.QAAP_TENANT_BACKEND_MODE = '0';
            const local = new RepairTestService();
            await local.repairBackendAccessToAgentEntries(cwd);
            expect(local.repairs).to.deep.equal([]);
            expect(warnings).to.deep.equal([]);
        });

        it('runs once more after an in-flight repair when it was requested again meanwhile', async () => {
            const service = new RepairTestService();
            let release!: (result: QaapTenantAccessCommandResult) => void;
            service.repairResponder = () => new Promise(resolve => { release = resolve; });
            const first = service.repairBackendAccessToAgentEntries(cwd);
            service.repairBackendAccessToAgentEntries(cwd);
            service.repairResponder = () => Promise.resolve({ ok: true });
            release({ ok: true });
            await first;
            await flush();
            expect(service.repairs).to.have.length(2);
        });

        it('starts a repair of each tenant root after its early workspace sweep', async () => {
            process.env.QAAP_TENANT_LOGIN = 'alice';
            const service = new RepairTestService();
            service.prewarm();
            expect(service.repairs).to.deep.equal([]);
            await flush();
            expect(service.repairs.map(call => findArgsOf(call)[0])).to.include(tenantRoot);
            // The workspace sweep ran first.
            const firstFind = service.commands.findIndex(command => command.file === 'find');
            const firstRepair = service.commands.findIndex(command => command.file === setprivPath);
            expect(firstFind).to.be.greaterThan(-1);
            expect(firstFind).to.be.lessThan(firstRepair);
        });

        it('matches only agent-owned entries in both branches, and only changed ones with -newerct (real find check)', async function (): Promise<void> {
            if (process.platform === 'win32' || typeof process.getuid !== 'function') {
                this.skip();
            }
            const subDir = path.join(cwd, 'sub');
            const filePath = path.join(subDir, 'copied.txt');
            fs.mkdirSync(subDir);
            fs.writeFileSync(filePath, 'ok\n');
            const service = new RepairTestService();
            await service.repairBackendAccessToAgentEntries(cwd);
            /** `-exec ... +` actions become `-print`; `-uid` becomes `uid`; grouping is kept as is. */
            const forRealFind = (repairArgs: readonly string[], uid: number, since?: number): string[] => {
                const out: string[] = [];
                for (let i = 0; i < repairArgs.length; i++) {
                    if (repairArgs[i] === '-uid') {
                        out.push('-uid', String(uid));
                        if (since !== undefined) {
                            out.push('-newerct', `@${since}`);
                        }
                        i++;
                    } else if (repairArgs[i] === '-exec') {
                        out.push('-print');
                        while (i < repairArgs.length && repairArgs[i] !== '+') {
                            i++;
                        }
                    } else {
                        out.push(repairArgs[i]);
                    }
                }
                return out;
            };
            const args = findArgsOf(service.repairs[0]);
            const currentUid = process.getuid!();
            const run = (uid: number, since?: number): string[] => {
                const result = spawnSync('find', forRealFind(args, uid, since), { encoding: 'utf8' });
                expect(result.status, result.stderr).to.equal(0);
                return result.stdout.trim().split(/\r?\n/).filter(Boolean);
            };
            expect(run(currentUid)).to.include.members([cwd, subDir, filePath]);
            expect(run(currentUid + 1), 'entries of another uid must not match either branch').to.deep.equal([]);
            // `-newerct @<epoch>` is GNU findutils (the tenant image); macOS find cannot parse `@<epoch>`.
            if (process.platform === 'linux') {
                const now = Math.floor(Date.now() / 1000);
                expect(run(currentUid, now + 60), 'unchanged entries must not match either branch').to.deep.equal([]);
                expect(run(currentUid, now - 60)).to.include.members([subDir, filePath]);
            }
        });
    });

    it('refuses tenant agent execution when the image has no non-root uid configured', () => {
        delete process.env.QAAP_AGENT_UID;
        const service = new TenantBackendAclTestService();
        expect(() => service.resolveSpawnIdentity(tenantCwd)).to.throw(/non-root QAAP_AGENT_UID/);
    });
});

describe('QaapTenantSpawnService.spawnArgvPrepared', () => {

    const originalMemoryLimit = process.env.QAAP_AGENT_MEMORY_LIMIT;
    const originalCpuLimit = process.env.QAAP_AGENT_CPU_LIMIT;
    const originalNodeEnv = process.env.NODE_ENV;
    const originalTenantBackendMode = process.env.QAAP_TENANT_BACKEND_MODE;
    const originalAgentUid = process.env.QAAP_AGENT_UID;
    const originalAgentGid = process.env.QAAP_AGENT_GID;
    const originalReposRoot = process.env.QAAP_REPOS_ROOT;
    const originalStorageRoot = process.env.QAAP_TENANT_AGENT_STORAGE_ROOT;
    const originalConfigRoot = process.env.QAAP_TENANT_CONFIG_ROOT;
    afterEach(() => {
        for (const [key, value] of [
            ['QAAP_TENANT_AGENT_STORAGE_ROOT', originalStorageRoot],
            ['QAAP_TENANT_CONFIG_ROOT', originalConfigRoot],
        ] as const) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        if (originalMemoryLimit === undefined) {
            delete process.env.QAAP_AGENT_MEMORY_LIMIT;
        } else {
            process.env.QAAP_AGENT_MEMORY_LIMIT = originalMemoryLimit;
        }
        if (originalCpuLimit === undefined) {
            delete process.env.QAAP_AGENT_CPU_LIMIT;
        } else {
            process.env.QAAP_AGENT_CPU_LIMIT = originalCpuLimit;
        }
        if (originalNodeEnv === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = originalNodeEnv;
        }
        if (originalTenantBackendMode === undefined) {
            delete process.env.QAAP_TENANT_BACKEND_MODE;
        } else {
            process.env.QAAP_TENANT_BACKEND_MODE = originalTenantBackendMode;
        }
        for (const [key, value] of [['QAAP_AGENT_UID', originalAgentUid], ['QAAP_AGENT_GID', originalAgentGid], ['QAAP_REPOS_ROOT', originalReposRoot]] as const) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });

    it('wraps argv in a systemd cgroup with memory and CPU limits on Linux', () => {
        process.env.QAAP_AGENT_MEMORY_LIMIT = '512MiB';
        process.env.QAAP_AGENT_CPU_LIMIT = '1.5';
        const svc = new TestTenantSpawnService();
        svc.linuxResourceLimits = true;
        svc.systemdRun = true;
        svc.spawnArgvPrepared('npm', ['run', 'dev'], { cwd: tenantCwd, env: {} });
        expect(svc.launches[0].file).to.equal('systemd-run');
        expect(svc.launches[0].args).to.include.members([
            '--user', '--scope', '--property=MemoryMax=536870912', '--property=CPUQuota=150%',
        ]);
        expect(svc.launches[0].args.slice(-4)).to.deep.equal(['--', 'npm', 'run', 'dev']);
        expect(svc.launches[0].options.shell).to.equal(false);
    });

    it('uses the system systemd manager when the backend runs as root', () => {
        const svc = new TestTenantSpawnService();
        svc.backendRoot = true;
        svc.linuxResourceLimits = true;
        svc.systemdRun = true;
        svc.spawnArgvPrepared('npm', ['run', 'dev'], { cwd: tenantCwd, env: {} });
        // A root backend launches the absolute, root-owned systemd-run so a tenant PATH cannot shadow it.
        expect(svc.launches[0].file).to.equal(resolveTrustedSystemExecutable('systemd-run') ?? 'systemd-run');
        expect(svc.launches[0].args).to.include('--system');
        expect(svc.launches[0].args).not.to.include('--user');
    });

    it('applies inherited rlimits on a non-systemd development Linux host', () => {
        const svc = new TestTenantSpawnService();
        svc.linuxResourceLimits = true;
        svc.systemdRun = false;
        svc.spawnArgvPrepared('node', ['-e', 'process.exit(0)'], { cwd: tenantCwd, env: {} });
        expect(svc.launches[0].file).to.equal('/bin/sh');
        expect(svc.launches[0].args[0]).to.equal('-c');
        expect(svc.launches[0].args[1]).to.contain('ulimit -v');
        expect(svc.launches[0].args.slice(-3)).to.deep.equal(['node', '-e', 'process.exit(0)']);
    });

    it('wraps nothing in the desktop app\'s backend, also on a Linux server reached over SSH (QAAP_DESKTOP=1)', () => {
        const previous = process.env.QAAP_DESKTOP;
        process.env.QAAP_DESKTOP = '1';
        try {
            for (const systemdRun of [false, true]) {
                const svc = new TestTenantSpawnService();
                svc.linuxResourceLimits = true;
                svc.systemdRun = systemdRun;
                svc.spawnArgvPrepared('copilot', ['login'], { cwd: tenantCwd, env: {} });
                // `ulimit -v` made Copilot's jemalloc fail to create threads (SIGABRT at sign-in).
                expect(svc.launches[0].file).to.equal('copilot');
                expect(svc.launches[0].args).to.deep.equal(['login']);
            }
        } finally {
            if (previous === undefined) {
                delete process.env.QAAP_DESKTOP;
            } else {
                process.env.QAAP_DESKTOP = previous;
            }
        }
    });

    it('rlimit fallback execs the wrapped executable itself, not its first argument', function (): void {
        // The fallback is Linux-only in production (isLinuxResourceLimitPlatform); it runs the
        // real /bin/sh ulimit script, whose -v/-t flags are not portable to macOS or Windows.
        if (process.platform !== 'linux') {
            this.skip();
        }
        const svc = new TestTenantSpawnService();
        svc.linuxResourceLimits = true;
        svc.systemdRun = false;
        svc.spawnArgvPrepared('/bin/echo', ['qaap-wrapped-ok'], { cwd: tenantCwd, env: {} });
        const launch = svc.launches[0];
        const result = spawnSync(launch.file, launch.args, { encoding: 'utf8' });
        expect(result.status).to.equal(0);
        expect(result.stdout.trim()).to.equal('qaap-wrapped-ok');
    });

    it('drops agent tasks to the configured non-root uid inside a backend-per-tenant container', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_AGENT_UID = '1001';
        process.env.QAAP_AGENT_GID = '1001';
        const svc = new TestTenantSpawnService();
        svc.backendRoot = true;
        svc.linuxResourceLimits = true;
        svc.systemdRun = false;
        svc.spawnArgvPrepared('npm', ['run', 'dev'], { cwd: tenantCwd, env: {} });
        // Only the OOM-preference shell wraps it (no host rlimit/systemd wrapper), and a root backend
        // launches the trusted absolute setpriv, never a PATH-resolved one.
        expect(svc.launches[0].file).to.equal('/bin/sh');
        expect(svc.launches[0].args[1]).to.contain('/proc/self/oom_score_adj');
        expect(svc.launches[0].args.slice(2)).to.deep.equal([
            'qaap-oom-preferred', svc.setprivPath, '--reuid', '1001', '--regid', '1001', '--clear-groups', '--', 'npm', 'run', 'dev',
        ]);
    });

    it('passes a shell command to the OOM-preference wrapper as one argument inside a tenant backend', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const svc = new TestTenantSpawnService();
        svc.backendRoot = false;
        svc.linuxResourceLimits = true;
        svc.spawn('npm run dev -- --port 5173', { cwd: tenantCwd, env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
        expect(svc.launches[0].file).to.equal('/bin/sh');
        expect(svc.launches[0].args[1]).to.match(/oom_score_adj; } 2>\/dev\/null; exec \/bin\/sh -c "\$1"$/);
        expect(svc.launches[0].args.slice(2)).to.deep.equal(['qaap-oom-preferred', 'npm run dev -- --port 5173']);
    });

    it('OOM-preference wrapper raises oom_score_adj and execs the wrapped executable itself', function (): void {
        // Real /bin/sh and /proc: Linux only (same reason as the rlimit fallback spec above).
        if (process.platform !== 'linux') {
            this.skip();
        }
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const svc = new TestTenantSpawnService();
        svc.backendRoot = false;
        svc.linuxResourceLimits = true;
        svc.spawnArgvPrepared('/bin/cat', ['/proc/self/oom_score_adj'], { cwd: tenantCwd, env: {} });
        const launch = svc.launches[0];
        const result = spawnSync(launch.file, launch.args, { encoding: 'utf8' });
        expect(result.status).to.equal(0);
        expect(result.stdout.trim()).to.equal('500');
    });

    it('keeps an already non-root tenant backend agent under the backend uid', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_AGENT_UID = '1001';
        process.env.QAAP_AGENT_GID = '1001';
        const svc = new TestTenantSpawnService();
        svc.backendRoot = false;
        svc.spawnArgvPrepared('npm', ['run', 'dev'], { cwd: tenantCwd, env: {} });
        expect(svc.launches[0].file).to.equal('npm');
        expect(svc.launches[0].args).to.deep.equal(['run', 'dev']);
    });

    it('refuses a non-root tenant backend when QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP is set', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP = '1';
        try {
            const svc = new TestTenantSpawnService();
            svc.backendRoot = false;
            expect(() => svc.resolveSpawnIdentity(tenantCwd)).to.throw(/own uid.*QAAP_TENANT_CONTAINER_UID=0/);
        } finally {
            delete process.env.QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP;
        }
    });

    it('keeps the inherited identity for a non-root tenant backend without the agent-drop flag', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        delete process.env.QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP;
        const svc = new TestTenantSpawnService();
        svc.backendRoot = false;
        expect(svc.resolveSpawnIdentity(tenantCwd)).to.deep.equal({});
    });

    it('drops to the agent uid for a root tenant backend with the agent-drop flag', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP = '1';
        process.env.QAAP_AGENT_UID = '1001';
        process.env.QAAP_AGENT_GID = '1001';
        try {
            const svc = new TestTenantSpawnService();
            svc.backendRoot = true;
            expect(svc.resolveSpawnIdentity(tenantCwd)).to.deep.equal({ uid: 1001, gid: 1001 });
        } finally {
            delete process.env.QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP;
        }
    });

    it('reports another identity for a root tenant backend and none for a non-root one', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        delete process.env.QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP;
        process.env.QAAP_AGENT_UID = '1001';
        process.env.QAAP_AGENT_GID = '1001';
        const svc = new TestTenantSpawnService();
        svc.backendRoot = true;
        expect(svc.runsAsAnotherIdentity(tenantCwd)).to.equal(true);
        svc.backendRoot = false;
        expect(svc.runsAsAnotherIdentity(tenantCwd)).to.equal(false);
    });

    it('reports another identity when the spawn identity cannot be resolved (fail closed)', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP = '1';
        try {
            const svc = new TestTenantSpawnService();
            svc.backendRoot = false;
            expect(svc.runsAsAnotherIdentity(tenantCwd)).to.equal(true);
        } finally {
            delete process.env.QAAP_TENANT_BACKEND_REQUIRE_AGENT_DROP;
        }
    });

    it('fails closed instead of spawning without limits in production host mode', () => {
        process.env.NODE_ENV = 'production';
        const svc = new TestTenantSpawnService();
        svc.linuxResourceLimits = true;
        svc.systemdRun = false;
        expect(() => svc.spawnArgvPrepared('node', [], { cwd: tenantCwd, env: {} }))
            .to.throw(/systemd-run with cgroups/);
        expect(svc.launches).to.have.length(0);
    });

    it('wraps the agent shell command itself in the same systemd cgroup', () => {
        const svc = new TestTenantSpawnService();
        svc.linuxResourceLimits = true;
        svc.systemdRun = true;
        svc.spawn('node -e "process.exit(0)"', { cwd: tenantCwd, env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
        expect(svc.launches[0].file).to.equal('systemd-run');
        expect(svc.launches[0].args.slice(-3)).to.deep.equal(['/bin/sh', '-c', 'node -e "process.exit(0)"']);
        expect(svc.launches[0].options.shell).to.equal(false);
    });

    it('wraps the dev command in setpriv --clear-groups when a uid drop applies', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = { uid: 20005, gid: 20005 };
        svc.spawnArgvPrepared('npm', ['run', 'dev'], { cwd: tenantCwd, env: {} });
        expect(svc.launches).to.have.length(1);
        expect(svc.launches[0].file).to.equal('setpriv');
        expect(svc.launches[0].args).to.deep.equal(
            ['--reuid', '20005', '--regid', '20005', '--clear-groups', '--', 'npm', 'run', 'dev']);
        // No Node-level uid/gid when setpriv does the drop.
        expect(svc.launches[0].options.uid).to.equal(undefined);
    });

    it('prepares the tenant tree (provision + chown) before spawning', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = { uid: 20005, gid: 20005 };
        svc.spawnArgvPrepared('npm', ['run', 'dev'], { cwd: tenantCwd, env: {} });
        expect(svc.prepared).to.deep.equal([tenantCwd]);
    });

    it('THROWS (fail-closed) when a drop is required but setpriv is unavailable — never an incomplete drop', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = { uid: 20005, gid: 20005 };
        svc.setpriv = false;
        expect(() => svc.spawnArgvPrepared('npm', ['run', 'dev'], { cwd: tenantCwd, env: {} })).to.throw(/setpriv/);
        expect(svc.launches).to.have.length(0);
    });

    it('spawns the command directly (no wrapper, no drop) when no uid applies (local dev)', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = {};
        svc.spawnArgvPrepared('npm', ['run', 'dev'], { cwd: tenantCwd, env: {} });
        expect(svc.launches[0].file).to.equal('npm');
        expect(svc.launches[0].args).to.deep.equal(['run', 'dev']);
        expect(svc.launches[0].options.uid).to.equal(undefined);
    });

    it('defaults the regid to the uid when no gid resolved', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = { uid: 20005 };
        svc.spawnArgvPrepared('pnpm', ['start'], { cwd: tenantCwd, env: {} });
        expect(svc.launches[0].args.slice(0, 4)).to.deep.equal(['--reuid', '20005', '--regid', '20005']);
    });
});

describe('QaapTenantSpawnService.wrapShellForTenant (interactive terminal)', () => {

    it('wraps the login shell in setpriv --clear-groups when a uid drop applies', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = { uid: 20005, gid: 20005 };
        const wrapped = svc.wrapShellForTenant(tenantCwd, '/bin/bash', ['-l']);
        expect(wrapped.file).to.equal('/usr/bin/setpriv');
        expect(wrapped.args).to.deep.equal(
            ['--reuid', '20005', '--regid', '20005', '--clear-groups', '--', '/bin/bash', '-l']);
    });

    it('provisions the tenant tree before returning the wrapped shell', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = { uid: 20005, gid: 20005 };
        svc.wrapShellForTenant(tenantCwd, '/bin/bash', []);
        expect(svc.prepared).to.deep.equal([tenantCwd]);
    });

    it('returns the shell unchanged when no uid drop applies (local dev)', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = {};
        const wrapped = svc.wrapShellForTenant(tenantCwd, '/bin/zsh', ['-l']);
        expect(wrapped).to.deep.equal({ file: '/bin/zsh', args: ['-l'] });
    });

    it('THROWS rather than leak a root shell when a drop is required but setpriv is missing', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = { uid: 20005, gid: 20005 };
        svc.setpriv = false;
        expect(() => svc.wrapShellForTenant(tenantCwd, '/bin/bash', ['-l'])).to.throw(/setpriv/);
    });

    describe('placement with a live task sandbox for the cwd', () => {
        const liveSandbox = { name: 'qaap-task-live' };

        function serviceWithLiveSandbox(): { svc: TestTenantSpawnService; interactive: unknown[][] } {
            const svc = new TestTenantSpawnService();
            svc.identity = { uid: 20005, gid: 20005 };
            const interactive: unknown[][] = [];
            Object.assign(svc, {
                taskSandbox: {
                    isEnabled: (): boolean => true,
                    sandboxFor: (): unknown => liveSandbox,
                    wrapInteractive: (...args: unknown[]): { file: string; args: string[] } => {
                        interactive.push(args);
                        return { file: 'docker', args: ['exec', '-it', 'qaap-task-live'] };
                    }
                }
            });
            return { svc, interactive };
        }

        it('joins the live task sandbox by default', () => {
            const { svc, interactive } = serviceWithLiveSandbox();
            const wrapped = svc.wrapShellForTenant(tenantCwd, '/bin/bash', ['-l']);
            expect(wrapped).to.deep.equal({ file: 'docker', args: ['exec', '-it', 'qaap-task-live'] });
            expect(interactive).to.have.lengthOf(1);
        });

        it('takes the normal tenant path with placement "tenant" and never calls wrapInteractive', () => {
            const { svc, interactive } = serviceWithLiveSandbox();
            const wrapped = svc.wrapShellForTenant(tenantCwd, '/bin/bash', ['-l'], undefined, { placement: 'tenant' });
            expect(interactive).to.have.lengthOf(0);
            expect(wrapped.file).to.equal('/usr/bin/setpriv');
            expect(wrapped.args).to.deep.equal(
                ['--reuid', '20005', '--regid', '20005', '--clear-groups', '--', '/bin/bash', '-l']);
            expect(svc.prepared).to.deep.equal([tenantCwd]);
        });
    });
});

describe('QaapTenantSpawnService.assertTenantCwdInProduction (B: fail-closed on non-tenant cwd)', () => {

    class ProdRootService extends QaapTenantSpawnService {
        protected override isBackendRoot(): boolean { return true; }
        check(cwd: string): void {
            (this as unknown as { assertTenantCwdInProduction(cwd: string): void }).assertTenantCwdInProduction(cwd);
        }
    }

    const originalNodeEnv = process.env.NODE_ENV;
    const originalFlag = process.env.QAAP_AGENT_UID_PER_USER;
    afterEach(() => {
        process.env.NODE_ENV = originalNodeEnv;
        if (originalFlag === undefined) { delete process.env.QAAP_AGENT_UID_PER_USER; } else { process.env.QAAP_AGENT_UID_PER_USER = originalFlag; }
    });

    it('REFUSES a non-tenant cwd in production with uid-per-user on (would fall to shared uid 1001)', () => {
        process.env.NODE_ENV = 'production';
        process.env.QAAP_AGENT_UID_PER_USER = '1';
        const svc = new ProdRootService();
        expect(() => svc.check('/workspace/legacy/clone/outside/tenant-tree')).to.throw(/tenant tree/);
    });

    it('allows a real tenant cwd', () => {
        process.env.NODE_ENV = 'production';
        process.env.QAAP_AGENT_UID_PER_USER = '1';
        // resolveQaapReposRoot() returns /workspace/repos under NODE_ENV=production, so the cwd must
        // live under it for resolveTenantIsolationRoot to find the segment.
        const svc = new ProdRootService();
        expect(() => svc.check('/workspace/repos/users/alice/octocat/hello')).to.not.throw();
    });

    it('allows a Windows-mangled tenant cwd (FileUri.fsPath from a Windows browser)', () => {
        process.env.NODE_ENV = 'production';
        process.env.QAAP_AGENT_UID_PER_USER = '1';
        const svc = new ProdRootService();
        expect(() => svc.check('/\\workspace\\repos\\users\\alice\\octocat\\hello')).to.not.throw();
    });

    it('is a no-op outside production (local dev unaffected)', () => {
        process.env.NODE_ENV = 'development';
        process.env.QAAP_AGENT_UID_PER_USER = '1';
        const svc = new ProdRootService();
        expect(() => svc.check('/tmp/anything')).to.not.throw();
    });

    it('is a no-op when uid-per-user is off (shared-uid single-user box)', () => {
        process.env.NODE_ENV = 'production';
        delete process.env.QAAP_AGENT_UID_PER_USER;
        const svc = new ProdRootService();
        expect(() => svc.check('/tmp/anything')).to.not.throw();
    });
});

describe('QaapTenantSpawnService.wrapGitForTenant (mutating git over a tenant repo)', () => {

    it('wraps git in setpriv + disables hooks when a uid drop applies', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = { uid: 20005, gid: 20005 };
        const wrapped = svc.wrapGitForTenant('/workspace/repos/users/alice/o/r', ['worktree', 'add', '-b', 'b', '/wt', 'HEAD']);
        expect(wrapped.file).to.equal('/usr/bin/setpriv');
        expect(wrapped.args).to.deep.equal([
            '--reuid', '20005', '--regid', '20005', '--clear-groups', '--',
            'git', '-c', 'safe.directory=*', '-c', 'core.hooksPath=/dev/null', '-C', path.resolve('/workspace/repos/users/alice/o/r'),
            'worktree', 'add', '-b', 'b', '/wt', 'HEAD',
        ]);
    });

    it('trusts the repo in prepared git only after a uid drop, and only for git', () => {
        const svc = new TestTenantSpawnService();
        const cwd = '/workspace/repos/users/alice/o/r';
        svc.identity = { uid: 20005, gid: 20005 };
        svc.spawnArgvPrepared('git', ['status'], { cwd, env: {} });
        svc.spawnArgvPrepared('npm', ['test'], { cwd, env: {} });
        svc.identity = {};
        svc.spawnArgvPrepared('git', ['status'], { cwd, env: {} });
        const argv = svc.launches.map(launch => launch.args.join(' '));
        expect(argv[0]).to.contain('-- git -c safe.directory=* status');
        expect(argv[1]).to.not.contain('safe.directory');
        expect(argv[2]).to.not.contain('safe.directory');
    });

    it('command-line trust clears dubious ownership when the system config is ignored', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-dubious-'));
        const repo = path.join(root, 'repo');
        fs.mkdirSync(repo);
        // An empty file instead of os.devNull: git for Windows does not reliably treat `NUL` as an empty config.
        const globalConfig = path.join(root, 'empty.gitconfig');
        fs.writeFileSync(globalConfig, '');
        const env = { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
        const git = (...args: string[]): ReturnType<typeof spawnSync> => spawnSync('git', args, { cwd: repo, env, encoding: 'utf8' });
        try {
            const init = spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8' });
            expect(init.status, String(init.stderr)).to.equal(0);
            const refused = git('status', '--porcelain');
            expect(refused.status, 'git must refuse without the trust').to.not.equal(0);
            const trusted = git('-c', 'safe.directory=*', 'status', '--porcelain');
            expect(trusted.status, String(trusted.stderr)).to.equal(0);
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('returns plain git (still hooks-disabled) when no uid drop applies (local dev)', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = {};
        const wrapped = svc.wrapGitForTenant('/repo', ['merge', '--no-ff', 'x']);
        expect(wrapped.file).to.equal('git');
        expect(wrapped.args).to.deep.equal(['-c', 'core.hooksPath=/dev/null', '-C', path.resolve('/repo'), 'merge', '--no-ff', 'x']);
    });
});

describe('QaapTenantSpawnService.resolveProcessEnv', () => {

    const original = process.env.QAAP_AGENT_UID_PER_USER;
    const originalContainerHome = process.env.QAAP_TENANT_CONTAINER_HOME;
    const originalTenantBackendMode = process.env.QAAP_TENANT_BACKEND_MODE;
    afterEach(() => {
        if (original === undefined) {
            delete process.env.QAAP_AGENT_UID_PER_USER;
        } else {
            process.env.QAAP_AGENT_UID_PER_USER = original;
        }
        if (originalContainerHome === undefined) {
            delete process.env.QAAP_TENANT_CONTAINER_HOME;
        } else {
            process.env.QAAP_TENANT_CONTAINER_HOME = originalContainerHome;
        }
        if (originalTenantBackendMode === undefined) {
            delete process.env.QAAP_TENANT_BACKEND_MODE;
        } else {
            process.env.QAAP_TENANT_BACKEND_MODE = originalTenantBackendMode;
        }
    });

    it('points HOME/USER at the tenant home when a uid drop applies', () => {
        process.env.QAAP_AGENT_UID_PER_USER = '1';
        const svc = new TestTenantSpawnService();
        svc.identity = { uid: 20005, gid: 20005 };
        const env = svc.resolveProcessEnv(tenantCwd, { PATH: '/usr/bin' });
        expect(env.HOME).to.equal(resolveTenantHome('alice'));
        expect(env.USER).to.equal('qaap-t-alice');
        expect(env.LOGNAME).to.equal('qaap-t-alice');
        expect(env.PATH).to.equal('/usr/bin'); // base preserved
    });

    it('is a no-op when no uid drop applies (env unchanged)', () => {
        const svc = new TestTenantSpawnService();
        svc.identity = {};
        const env = svc.resolveProcessEnv(tenantCwd, { PATH: '/usr/bin', HOME: '/root' });
        expect(env.HOME).to.equal('/root');
        expect(env.USER).to.equal(undefined);
    });

    it('keeps Docker worker commands on the worker-local HOME instead of the host tenant HOME', () => {
        process.env.QAAP_TENANT_CONTAINER_HOME = '/tmp/alice-home';
        const svc = new TestTenantSpawnService();
        svc.container = true;
        svc.identity = { uid: 20005, gid: 20005 };
        const env = svc.resolveProcessEnv(tenantCwd, { PATH: '/usr/bin', HOME: '/root' });
        expect(env.HOME).to.equal('/tmp/alice-home');
        expect(env.USER).to.equal('qaap-tenant');
        expect(env.LOGNAME).to.equal('qaap-tenant');
    });

    it('keeps a backend running inside a tenant worker on the worker-local HOME', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const svc = new TestTenantSpawnService();
        const env = svc.resolveProcessEnv(tenantCwd, { PATH: '/usr/bin', HOME: '/home/theia' });
        expect(env.HOME).to.equal('/tmp/qaap-home');
        expect(env.USER).to.equal('theia');
        expect(env.LOGNAME).to.equal('theia');
    });

    it('uses the non-root agent identity after a rootless tenant backend drops uid', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        const svc = new TestTenantSpawnService();
        svc.backendRoot = true;
        const env = svc.resolveProcessEnv(tenantCwd, { PATH: '/usr/bin', HOME: '/home/theia' });
        expect(env.HOME).to.equal('/tmp/qaap-home');
        expect(env.USER).to.equal('qaap-agent');
        expect(env.LOGNAME).to.equal('qaap-agent');
    });

    it('moves package caches and agent data of a tenant backend to its disk-backed config mount', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_TENANT_CONFIG_ROOT = '/home/theia/.qaap';
        delete process.env.QAAP_TENANT_AGENT_STORAGE_ROOT;
        const svc = new TestTenantSpawnService();
        const env = svc.resolveProcessEnv(tenantCwd, { PATH: '/usr/bin' });
        const root = '/home/theia/.qaap/.qaap-agent-storage';
        // Agent config stays on the tenant's writable tmpfs; caches and data use its disk mount.
        expect(env.HOME).to.equal('/tmp/qaap-home');
        expect(env.XDG_CACHE_HOME).to.equal(`${root}/cache`);
        expect(env.XDG_DATA_HOME).to.equal(`${root}/data`);
        expect(env.npm_config_cache).to.equal(`${root}/cache/npm`);
        expect(env.npm_config_store_dir).to.equal(`${root}/cache/pnpm-store`);
        expect(env.PNPM_STORE_DIR).to.equal(`${root}/cache/pnpm-store`);
        expect(env.BUN_INSTALL_CACHE_DIR).to.equal(`${root}/cache/bun`);
        expect(env.YARN_GLOBAL_FOLDER).to.equal(`${root}/data/yarn-berry`);
        expect(env).not.to.have.property('YARN_CACHE_FOLDER');
        expect(svc.storagePrepared).to.deep.equal([root]);
    });

    it('links the CLI sign-in state of the tmpfs HOME to the disk-backed storage once', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_TENANT_CONFIG_ROOT = '/home/theia/.qaap';
        delete process.env.QAAP_TENANT_AGENT_STORAGE_ROOT;
        const originalAgentUid = process.env.QAAP_AGENT_UID;
        process.env.QAAP_AGENT_UID = '1001';
        try {
            const svc = new TestTenantSpawnService();
            svc.backendRoot = true;
            svc.resolveProcessEnv(tenantCwd, {});
            svc.resolveProcessEnv(tenantCwd, {});
            expect(svc.linkedHomes).to.deep.equal([{
                home: '/tmp/qaap-home',
                persistentHome: '/home/theia/.qaap/.qaap-agent-storage/home',
                owner: { uid: 1001, gid: 1001 },
            }]);

            process.env.QAAP_TENANT_AGENT_STORAGE_ROOT = 'off';
            const disabled = new TestTenantSpawnService();
            disabled.resolveProcessEnv(tenantCwd, {});
            expect(disabled.linkedHomes).to.deep.equal([]);
        } finally {
            if (originalAgentUid === undefined) {
                delete process.env.QAAP_AGENT_UID;
            } else {
                process.env.QAAP_AGENT_UID = originalAgentUid;
            }
        }
    });

    it('honours an explicit agent storage root and an explicit opt-out', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_TENANT_AGENT_STORAGE_ROOT = '/srv/cache/';
        const svc = new TestTenantSpawnService();
        expect(svc.resolveProcessEnv(tenantCwd, {}).XDG_CACHE_HOME).to.equal('/srv/cache/cache');

        process.env.QAAP_TENANT_AGENT_STORAGE_ROOT = 'off';
        const disabled = svc.resolveProcessEnv(tenantCwd, {});
        expect(disabled.HOME).to.equal('/tmp/qaap-home');
        expect(disabled).not.to.have.property('XDG_CACHE_HOME');
        expect(disabled).not.to.have.property('npm_config_cache');

        // Relative paths would resolve against each child's cwd (the user's repo): ignore them.
        process.env.QAAP_TENANT_AGENT_STORAGE_ROOT = 'relative/cache';
        expect(svc.resolveProcessEnv(tenantCwd, {})).not.to.have.property('XDG_DATA_HOME');
    });

    it('does not relocate caches of host-routed worker commands without an in-container root', () => {
        delete process.env.QAAP_TENANT_AGENT_STORAGE_ROOT;
        const svc = new TestTenantSpawnService();
        svc.container = true;
        const env = svc.resolveProcessEnv(tenantCwd, {});
        expect(env.HOME).to.equal('/tmp/qaap-home');
        expect(env).not.to.have.property('XDG_CACHE_HOME');

        process.env.QAAP_TENANT_AGENT_STORAGE_ROOT = '/workspace/.qaap-agent-storage';
        const configured = svc.resolveProcessEnv(tenantCwd, {});
        expect(configured.npm_config_cache).to.equal('/workspace/.qaap-agent-storage/cache/npm');
        // The control plane cannot create in-container paths; the worker's tools create them.
        expect(svc.storagePrepared).to.deep.equal([]);
    });

    it('never adds cache relocation to host uid-drop processes (their HOME is already on disk)', () => {
        process.env.QAAP_AGENT_UID_PER_USER = '1';
        process.env.QAAP_TENANT_AGENT_STORAGE_ROOT = '/srv/cache';
        const svc = new TestTenantSpawnService();
        svc.identity = { uid: 20005, gid: 20005 };
        const env = svc.resolveProcessEnv(tenantCwd, { PATH: '/usr/bin' });
        expect(env.HOME).to.equal(resolveTenantHome('alice'));
        expect(env).not.to.have.property('XDG_CACHE_HOME');
    });
});

class LaunchFileProbeService extends QaapTenantSpawnService {
    backendRoot = true;

    protected override isBackendRoot(): boolean {
        return this.backendRoot;
    }

    launchFile(file: string, env: NodeJS.ProcessEnv, shell?: boolean): string {
        return this.resolveLaunchFile(file, { env, shell });
    }
}

describe('QaapTenantSpawnService root launch resolution', () => {
    /** Needs a directory root does not own, so it cannot run as root. */
    const posixNonRootIt = process.platform === 'win32' || process.getuid?.() === 0 ? it.skip : it;
    let sandbox: string;

    beforeEach(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-launch-file-'));
    });

    afterEach(() => {
        fs.rmSync(sandbox, { recursive: true, force: true });
    });

    posixNonRootIt('refuses to run as root a bare command found only in a tenant-writable PATH entry', () => {
        const tenantBin = path.join(sandbox, '.qaap', 'cli', 'bin');
        fs.mkdirSync(tenantBin, { recursive: true });
        const planted = path.join(tenantBin, 'qaap-planted-helper');
        fs.writeFileSync(planted, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const env = { PATH: [tenantBin, '/usr/bin', '/bin'].join(path.delimiter) };
        const svc = new LaunchFileProbeService();

        expect(() => svc.launchFile('qaap-planted-helper', env)).to.throw(/root does not own/);
        // A shadowed system tool resolves to the root-owned copy, not the planted one.
        fs.copyFileSync(planted, path.join(tenantBin, 'sh'));
        fs.chmodSync(path.join(tenantBin, 'sh'), 0o755);
        expect(svc.launchFile('sh', env)).to.match(/^\/(usr\/)?bin\/sh$/);
        // Unknown names keep spawn's own ENOENT; explicit paths, shells and non-root backends are untouched.
        expect(svc.launchFile('qaap-missing-helper', env)).to.equal('qaap-missing-helper');
        expect(svc.launchFile('/bin/sh', env)).to.equal('/bin/sh');
        expect(svc.launchFile('qaap-planted-helper -x', env, true)).to.equal('qaap-planted-helper -x');
        svc.backendRoot = false;
        expect(svc.launchFile('qaap-planted-helper', env)).to.equal('qaap-planted-helper');
    });
});

describe('QaapTenantSpawnService.grantAgentWorkspaceDirectories (directories created after the sweep)', () => {
    const envKeys = [
        'QAAP_CLOUD_MODE', 'QAAP_TENANT_CONTAINER_ISOLATION', 'QAAP_TENANT_BACKEND_MODE', 'QAAP_AGENT_UID', 'QAAP_AGENT_GID',
        'QAAP_AGENT_UID_PER_USER', 'QAAP_REPOS_ROOT', 'QAAP_TENANT_AGENT_ACCESS',
    ] as const;
    const saved: Partial<Record<typeof envKeys[number], string | undefined>> = {};
    let reposRoot: string;
    let localDir: string;
    let target: string;

    beforeEach(() => {
        for (const key of envKeys) {
            saved[key] = process.env[key];
        }
        reposRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-tenant-dir-grant-'));
        localDir = path.join(reposRoot, 'users', 'alice', 'local');
        target = path.join(localDir, 'my-app');
        fs.mkdirSync(target, { recursive: true });
        process.env.QAAP_CLOUD_MODE = 'local';
        process.env.QAAP_TENANT_CONTAINER_ISOLATION = '0';
        process.env.QAAP_TENANT_BACKEND_MODE = '1';
        process.env.QAAP_AGENT_UID = '1001';
        process.env.QAAP_AGENT_GID = '1001';
        process.env.QAAP_AGENT_UID_PER_USER = '0';
        process.env.QAAP_REPOS_ROOT = reposRoot;
        delete process.env.QAAP_TENANT_AGENT_ACCESS;
    });

    afterEach(() => {
        for (const key of envKeys) {
            const value = saved[key];
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        fs.rmSync(reposRoot, { recursive: true, force: true });
    });

    it('ACL mode grants both directories in one setfacl with a default ACL for new children', () => {
        const service = new TenantBackendAclTestService();
        service.grantAgentWorkspaceDirectories(localDir, [localDir, target]);
        expect(service.commands).to.deep.equal([
            { file: 'setfacl', args: ['-m', 'u:1001:rwx,d:u:1001:rwx,d:u:0:rwx', localDir, target] },
        ]);
    });

    it('group mode changes the group without following links, then sets g+rwxs on both directories', () => {
        process.env.QAAP_TENANT_AGENT_ACCESS = 'group';
        const service = new TenantBackendAclTestService();
        service.grantAgentWorkspaceDirectories(localDir, [localDir, target]);
        expect(service.commands).to.deep.equal([
            { file: 'chgrp', args: ['-h', '1001', localDir, target] },
            { file: 'chmod', args: ['g+rwxs', localDir, target] },
        ]);
    });

    it('does nothing outside a root tenant backend (local development, not hosted)', () => {
        process.env.QAAP_TENANT_BACKEND_MODE = '0';
        const service = new TenantBackendAclTestService();
        service.grantAgentWorkspaceDirectories(localDir, [localDir, target]);
        expect(service.commands).to.deep.equal([]);
        expect(service.isAgentWorkspaceDirectoryGrantApplicable()).to.equal(false);
    });

    it('throws with the concrete reason when the grant command fails', () => {
        class FailingService extends TenantBackendAclTestService {
            protected override runTenantAccessCommand(file: string, args: readonly string[]): QaapTenantAccessCommandResult {
                this.commands.push({ file, args });
                return { ok: false, reason: 'setfacl: Operation not supported' };
            }
        }
        const service = new FailingService();
        expect(() => service.grantAgentWorkspaceDirectories(localDir, [localDir, target]))
            .to.throw(`Could not grant the non-root agent uid 1001 access to ${localDir}, ${target} (setfacl: Operation not supported).`);
    });
});
