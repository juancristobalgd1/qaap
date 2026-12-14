// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapTenantSpawnService, type QaapTenantAccessCommandResult } from './qaap-tenant-spawn-service';

const AGENT_UID = '1001';
const ENV_KEYS = ['QAAP_AGENT_UID', 'QAAP_AGENT_GID', 'QAAP_TENANT_AGENT_ACCESS', 'QAAP_TENANT_BACKEND_MODE'] as const;

/**
 * Records the grant commands instead of running them. The backend identity is explicit (`root`, `uid`), never the test
 * runner's own: CI runs as uid 1001, the same value as the agent uid here.
 */
class AttachmentGrantService extends QaapTenantSpawnService {
    readonly commands: Array<{ file: string; args: readonly string[] }> = [];
    readonly identityCwds: string[] = [];

    constructor(
        protected readonly root: boolean = true,
        protected readonly uid: number = root ? 0 : 4242,
        protected readonly ownerIdentity?: { uid?: number; gid?: number },
    ) {
        super();
    }

    protected override isBackendRoot(): boolean { return this.root; }
    protected override backendUid(): number | undefined { return this.uid; }
    protected override attachmentPlatform(): NodeJS.Platform { return 'linux'; }
    override resolveSpawnIdentity(cwd: string): { uid?: number; gid?: number } {
        this.identityCwds.push(cwd);
        if (!this.ownerIdentity) {
            throw new Error('no owner identity in this spec');
        }
        return this.ownerIdentity;
    }
    protected override runTenantAccessCommand(file: string, args: readonly string[]): QaapTenantAccessCommandResult {
        this.commands.push({ file, args: [...args] });
        return { ok: true };
    }
}

/**
 * Replaces a function of the real `fs` module with a recorder for the duration of `run`, restoring it afterwards. The
 * service reads `fs` through an import wrapper whose bindings forward to the module object, so patching that object works.
 */
function withFsStub(name: 'fchownSync' | 'fchmodSync', calls: unknown[][], run: () => void): void {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const realFs = require('fs') as Record<string, unknown>;
    const original = realFs[name];
    realFs[name] = (...args: unknown[]): void => {
        calls.push(args);
    };
    try {
        run();
    } finally {
        realFs[name] = original;
    }
}

describe('QaapTenantSpawnService attachment read grants', () => {
    const saved: Partial<Record<typeof ENV_KEYS[number], string | undefined>> = {};
    let base: string;
    let configRoot: string;
    let attachmentsRoot: string;
    let ownerDirectory: string;
    let file: string;

    beforeEach(function (): void {
        if (process.platform === 'win32') {
            this.skip();
        }
        for (const key of ENV_KEYS) {
            saved[key] = process.env[key];
        }
        process.env.QAAP_AGENT_UID = AGENT_UID;
        process.env.QAAP_AGENT_GID = AGENT_UID;
        delete process.env.QAAP_TENANT_AGENT_ACCESS;
        base = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-attachment-grant-'));
        configRoot = path.join(base, '.qaap');
        attachmentsRoot = path.join(configRoot, 'agent-attachments');
        ownerDirectory = path.join(attachmentsRoot, 'alice');
        fs.mkdirSync(ownerDirectory, { recursive: true, mode: 0o700 });
        file = path.join(ownerDirectory, 'abc.txt');
        fs.writeFileSync(file, 'hello', { mode: 0o600 });
    });

    afterEach(() => {
        for (const key of ENV_KEYS) {
            const value = saved[key];
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        if (base) {
            fs.rmSync(base, { recursive: true, force: true });
        }
    });

    describe('grantAgentAttachmentDirectoryAccess', () => {
        it('walks physically and grants traverse on both roots and read-only on the owner directory', () => {
            const service = new AttachmentGrantService();
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory)).to.equal(true);
            expect(service.commands).to.deep.equal([
                { file: 'setfacl', args: ['-P', '-m', `u:${AGENT_UID}:--x`, configRoot] },
                { file: 'setfacl', args: ['-P', '-m', `u:${AGENT_UID}:--x`, attachmentsRoot] },
                { file: 'setfacl', args: ['-P', '-m', `u:${AGENT_UID}:r-x`, ownerDirectory] },
            ]);
        });

        it('uses chgrp -h and chmod for the directories in group mode', () => {
            process.env.QAAP_TENANT_AGENT_ACCESS = 'group';
            const service = new AttachmentGrantService();
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory)).to.equal(true);
            expect(service.commands).to.deep.equal([
                { file: 'chgrp', args: ['-h', AGENT_UID, configRoot] },
                { file: 'chmod', args: ['g=x', configRoot] },
                { file: 'chgrp', args: ['-h', AGENT_UID, attachmentsRoot] },
                { file: 'chmod', args: ['g=x', attachmentsRoot] },
                { file: 'chgrp', args: ['-h', AGENT_UID, ownerDirectory] },
                { file: 'chmod', args: ['g=rx', ownerDirectory] },
            ]);
        });

        it('refuses a symlinked owner directory without running any command', () => {
            const moved = path.join(base, 'moved-owner');
            fs.renameSync(ownerDirectory, moved);
            fs.symlinkSync(moved, ownerDirectory);
            const service = new AttachmentGrantService();
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory)).to.equal(false);
            expect(service.commands).to.deep.equal([]);
        });

        it('reports false when the grant command fails', () => {
            class FailingService extends AttachmentGrantService {
                protected override runTenantAccessCommand(command: string, args: readonly string[]): QaapTenantAccessCommandResult {
                    this.commands.push({ file: command, args });
                    return { ok: false, reason: 'setfacl: Operation not supported' };
                }
            }
            expect(new FailingService().grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory)).to.equal(false);
        });
    });

    describe('grantAgentAttachmentFileAccess', () => {
        it('grants the agent read-only through setfacl -P on the path after the descriptor check', () => {
            const fd = fs.openSync(file, 'r');
            try {
                const service = new AttachmentGrantService();
                expect(service.grantAgentAttachmentFileAccess(fd, file)).to.equal(true);
                expect(service.commands).to.deep.equal([
                    { file: 'setfacl', args: ['-P', '-m', `u:${AGENT_UID}:r--`, file] },
                ]);
            } finally {
                fs.closeSync(fd);
            }
        });

        it('applies fchown and fchmod to the descriptor in group mode, never a path command', () => {
            process.env.QAAP_TENANT_AGENT_ACCESS = 'group';
            const fd = fs.openSync(file, 'r');
            const owned: unknown[][] = [];
            const modes: unknown[][] = [];
            try {
                const service = new AttachmentGrantService();
                withFsStub('fchownSync', owned, () => {
                    withFsStub('fchmodSync', modes, () => {
                        expect(service.grantAgentAttachmentFileAccess(fd, file)).to.equal(true);
                    });
                });
                expect(owned).to.deep.equal([[fd, -1, Number(AGENT_UID)]]);
                expect(modes).to.deep.equal([[fd, 0o640]]);
                expect(service.commands).to.deep.equal([]);
            } finally {
                fs.closeSync(fd);
            }
        });

        it('refuses a descriptor that is not the file at the path (inode mismatch)', () => {
            const other = path.join(ownerDirectory, 'other.txt');
            fs.writeFileSync(other, 'other');
            const fd = fs.openSync(other, 'r');
            try {
                const service = new AttachmentGrantService();
                expect(service.grantAgentAttachmentFileAccess(fd, file)).to.equal(false);
                expect(service.commands).to.deep.equal([]);
            } finally {
                fs.closeSync(fd);
            }
        });

        it('refuses a file whose owner directory is a symlink', () => {
            const moved = path.join(base, 'moved-owner');
            fs.renameSync(ownerDirectory, moved);
            fs.symlinkSync(moved, ownerDirectory);
            const linkedFile = path.join(ownerDirectory, 'abc.txt');
            const fd = fs.openSync(path.join(moved, 'abc.txt'), 'r');
            try {
                const service = new AttachmentGrantService();
                expect(service.grantAgentAttachmentFileAccess(fd, linkedFile)).to.equal(false);
                expect(service.commands).to.deep.equal([]);
            } finally {
                fs.closeSync(fd);
            }
        });
    });

    describe('gating', () => {
        it('needs no grant without an agent uid', () => {
            delete process.env.QAAP_AGENT_UID;
            const service = new AttachmentGrantService();
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory)).to.equal(true);
            const fd = fs.openSync(file, 'r');
            try {
                expect(service.grantAgentAttachmentFileAccess(fd, file)).to.equal(true);
            } finally {
                fs.closeSync(fd);
            }
            expect(service.commands).to.deep.equal([]);
        });

        it('needs no grant when the agent uid is the backend uid', () => {
            process.env.QAAP_AGENT_UID = '1001';
            const service = new AttachmentGrantService(true, 1001);
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory)).to.equal(true);
            expect(service.commands).to.deep.equal([]);
        });

        it('refuses, without a command, when the agent uid differs and the backend is not root', () => {
            const service = new AttachmentGrantService(false);
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory)).to.equal(false);
            const fd = fs.openSync(file, 'r');
            try {
                expect(service.grantAgentAttachmentFileAccess(fd, file)).to.equal(false);
            } finally {
                fs.closeSync(fd);
            }
            expect(service.commands).to.deep.equal([]);
        });

        it('needs no grant on Windows', () => {
            class WindowsService extends AttachmentGrantService {
                protected override attachmentPlatform(): NodeJS.Platform { return 'win32'; }
            }
            const service = new WindowsService();
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory)).to.equal(true);
            expect(service.commands).to.deep.equal([]);
        });

        it('does not depend on the tenant backend mode', () => {
            process.env.QAAP_TENANT_BACKEND_MODE = '0';
            const service = new AttachmentGrantService();
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory)).to.equal(true);
            expect(service.commands.length).to.equal(3);
        });
    });

    describe('owner identity', () => {
        it("grants the uid the owner's agents run as (uid-per-user), resolved from the owner's repositories", () => {
            const service = new AttachmentGrantService(true, 0, { uid: 2042, gid: 3042 });
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory, 'Alice')).to.equal(true);
            expect(service.commands.map(command => command.args[2])).to.deep.equal(['u:2042:--x', 'u:2042:--x', 'u:2042:r-x']);
            expect(service.identityCwds).to.have.length(1);
            // The login keeps its case: per-user repository segments are case-sensitive.
            expect(service.identityCwds[0]).to.contain('Alice');
        });

        it("uses the owner's group for the descriptor in group mode", () => {
            process.env.QAAP_TENANT_AGENT_ACCESS = 'group';
            const fd = fs.openSync(file, 'r');
            const owned: unknown[][] = [];
            const modes: unknown[][] = [];
            try {
                const service = new AttachmentGrantService(true, 0, { uid: 2042, gid: 3042 });
                withFsStub('fchownSync', owned, () => {
                    withFsStub('fchmodSync', modes, () => {
                        expect(service.grantAgentAttachmentFileAccess(fd, file, 'Alice')).to.equal(true);
                    });
                });
                expect(owned).to.deep.equal([[fd, -1, 3042]]);
            } finally {
                fs.closeSync(fd);
            }
        });

        it('falls back to QAAP_AGENT_UID when the owner identity cannot be resolved', () => {
            const service = new AttachmentGrantService(true, 0);
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory, 'alice')).to.equal(true);
            expect(service.commands[0].args[2]).to.equal(`u:${AGENT_UID}:--x`);
        });

        it('needs no grant when the owner identity is the backend itself', () => {
            const service = new AttachmentGrantService(true, 0, {});
            expect(service.grantAgentAttachmentDirectoryAccess(configRoot, attachmentsRoot, ownerDirectory, 'alice')).to.equal(true);
            expect(service.commands).to.deep.equal([]);
        });
    });
});
