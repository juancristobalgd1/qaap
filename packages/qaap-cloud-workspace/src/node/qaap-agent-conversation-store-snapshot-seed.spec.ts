// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { snapshotWorktreeTree } from '@theia/qaap-shared-core/lib/node/qaap-git-tree-diff';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';
import { snapshotWorktreeTreeForStore } from './qaap-agent-conversation-store-thought-brief2';

const GIT_ARGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', '-c', 'user.email=spec@qaap.local', '-c', 'user.name=spec'];

function runGit(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string } {
    const result = spawnSync('git', [...GIT_ARGS, ...args], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, ...env, GIT_CONFIG_NOSYSTEM: '1' },
    });
    return { status: result.status, stdout: (result.stdout ?? '').replace(/\r\n/g, '\n') };
}

interface MutatingCall {
    readonly args: string[];
    readonly indexFile: string | undefined;
    /** Bytes of the throwaway index at the moment git was invoked (undefined when it did not exist yet). */
    readonly indexBytesAtCall: Buffer | undefined;
}

interface TenantWrapperStub {
    /** Every `file args…` the store asked the tenant wrapper to run (git is never wrapped here: mutatingGit is stubbed). */
    readonly wrapped: string[];
    /** Makes the wrapper refuse commands whose file is listed, like a tenant that cannot run them. */
    readonly refuse: Set<string>;
}

function storeContext(calls: MutatingCall[], tenant?: TenantWrapperStub): QaapAgentConversationStoreContext {
    return {
        tenantSpawn: {
            runsAsAnotherIdentity: () => tenant !== undefined,
            wrapShellForTenant: (_cwd: string, file: string, args: readonly string[]) => {
                if (tenant === undefined) {
                    throw new Error('the default file ops must not use the tenant wrapper');
                }
                tenant.wrapped.push([file, ...args].join(' '));
                if (tenant.refuse.has(file)) {
                    throw new Error(`tenant refuses ${file}`);
                }
                return { file, args: [...args] };
            },
            tenantHomeEnvOverlay: () => ({}),
        },
        readGit: async (cwd: string, args: readonly string[]) => runGit(cwd, args),
        mutatingGit: async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => {
            const indexFile = env?.GIT_INDEX_FILE;
            calls.push({
                args,
                indexFile,
                indexBytesAtCall: indexFile && fs.existsSync(indexFile) ? fs.readFileSync(indexFile) : undefined,
            });
            return { ...runGit(cwd, args, env), stderr: '' };
        },
    } as unknown as QaapAgentConversationStoreContext;
}

describe('snapshotWorktreeTreeForStore seeds from the real worktree index', function (): void {
    this.timeout(60_000);

    let root: string;
    let repo: string;

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-snapshot-seed-')));
        repo = path.join(root, 'repo');
        fs.mkdirSync(repo);
        runGit(repo, ['init', '-q', '-b', 'main']);
        fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\n');
        fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\n');
        fs.writeFileSync(path.join(repo, 'other.txt'), 'other\n');
        runGit(repo, ['add', '-A']);
        runGit(repo, ['commit', '-q', '-m', 'init']);
        // Dirty tracked file, untracked file, and an ignored one that must stay out of the tree.
        fs.writeFileSync(path.join(repo, 'tracked.txt'), 'one\ntwo\n');
        fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');
        fs.writeFileSync(path.join(repo, 'ignored.log'), 'noise\n');
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    async function unseededTree(cwd: string, indexDir: string): Promise<string | undefined> {
        return snapshotWorktreeTree(cwd, async (gitCwd, args, env) => runGit(gitCwd, args, env), indexDir);
    }

    function expectCompleteTree(tree: string): void {
        const files = runGit(repo, ['ls-tree', '-r', '--name-only', tree]).stdout.trim().split('\n').sort();
        expect(files).to.deep.equal(['.gitignore', 'other.txt', 'tracked.txt', 'untracked.txt']);
        expect(runGit(repo, ['show', `${tree}:tracked.txt`]).stdout).to.equal('one\ntwo\n');
    }

    it('copies the real index into the throwaway index and only runs add -A, leaving the real index untouched', async () => {
        const realIndex = path.join(repo, '.git', 'index');
        const realBefore = fs.readFileSync(realIndex);
        const calls: MutatingCall[] = [];

        const tree = await snapshotWorktreeTreeForStore(storeContext(calls), repo);

        expect(tree).to.match(/^[0-9a-f]{40}$/);
        expect(calls.map(call => call.args.slice(0, 2).join(' '))).to.deep.equal(['add -A', 'write-tree']);
        expect(calls[0].indexFile).to.be.a('string').and.not.equal(realIndex);
        expect(calls[0].indexBytesAtCall, 'seeded before add -A').to.not.equal(undefined);
        expect(calls[0].indexBytesAtCall!.equals(realBefore)).to.equal(true);
        expect(fs.readFileSync(realIndex).equals(realBefore)).to.equal(true);
        expect(fs.readdirSync(path.join(repo, '.git')).filter(name => name.startsWith('qaap-ckpt-'))).to.deep.equal([]);
    });

    it('produces the same tree as the cold, unseeded snapshot (dirty tracked and untracked files, not ignored ones)', async () => {
        const seeded = await snapshotWorktreeTreeForStore(storeContext([]), repo);
        const cold = await unseededTree(repo, path.join(repo, '.git'));

        expect(seeded).to.match(/^[0-9a-f]{40}$/);
        expect(seeded).to.equal(cold);
        expectCompleteTree(seeded!);
    });

    it('uses the per-worktree index of a linked worktree', async () => {
        const linked = path.join(root, 'linked');
        expect(runGit(repo, ['worktree', 'add', '-q', '-b', 'task', linked]).status).to.equal(0);
        fs.writeFileSync(path.join(linked, 'tracked.txt'), 'one\ntwo\n');
        fs.writeFileSync(path.join(linked, 'untracked.txt'), 'new\n');
        const gitDir = runGit(linked, ['rev-parse', '--absolute-git-dir']).stdout.trim();
        const calls: MutatingCall[] = [];

        const seeded = await snapshotWorktreeTreeForStore(storeContext(calls), linked);
        const cold = await unseededTree(linked, gitDir);

        expect(calls[0].args.slice(0, 2)).to.deep.equal(['add', '-A']);
        expect(calls[0].indexBytesAtCall!.equals(fs.readFileSync(path.join(gitDir, 'index')))).to.equal(true);
        expect(seeded).to.match(/^[0-9a-f]{40}$/);
        expect(seeded).to.equal(cold);
    });

    describe('when git runs as another identity (per-tenant backend)', () => {
        it('copies the seed index and removes the temporary files through the tenant wrapper', async () => {
            const realIndex = path.join(repo, '.git', 'index');
            const realBefore = fs.readFileSync(realIndex);
            const tenant: TenantWrapperStub = { wrapped: [], refuse: new Set() };
            const calls: MutatingCall[] = [];

            const tree = await snapshotWorktreeTreeForStore(storeContext(calls, tenant), repo);

            expect(tree).to.match(/^[0-9a-f]{40}$/);
            expect(calls.map(call => call.args.slice(0, 2).join(' '))).to.deep.equal(['add -A', 'write-tree']);
            expect(calls[0].indexBytesAtCall!.equals(realBefore)).to.equal(true);
            const tmpIndex = calls[0].indexFile!;
            expect(tenant.wrapped).to.deep.equal([
                `cp -p -- ${realIndex} ${tmpIndex}`,
                `rm -f -- ${tmpIndex} ${tmpIndex}.lock`,
            ]);
            expect(fs.readFileSync(realIndex).equals(realBefore)).to.equal(true);
            expect(fs.readdirSync(path.join(repo, '.git')).filter(name => name.startsWith('qaap-ckpt-'))).to.deep.equal([]);
            expect(tree).to.equal(await unseededTree(repo, path.join(repo, '.git')));
        });

        it('falls back to read-tree HEAD when the tenant cannot copy the index', async () => {
            const tenant: TenantWrapperStub = { wrapped: [], refuse: new Set(['cp']) };
            const calls: MutatingCall[] = [];

            const tree = await snapshotWorktreeTreeForStore(storeContext(calls, tenant), repo);

            expect(calls[0].args.slice(0, 2)).to.deep.equal(['read-tree', 'HEAD']);
            expect(tree).to.match(/^[0-9a-f]{40}$/);
            expectCompleteTree(tree!);
            // The removal still goes through the wrapper; this stub refuses only `cp`, so nothing is left behind.
            expect(tenant.wrapped.some(command => command.startsWith('rm -f -- '))).to.equal(true);
            expect(fs.readdirSync(path.join(repo, '.git')).filter(name => name.startsWith('qaap-ckpt-'))).to.deep.equal([]);
        });
    });

    it('falls back to read-tree HEAD when the real index cannot be copied', async () => {
        fs.rmSync(path.join(repo, '.git', 'index'), { force: true });
        const calls: MutatingCall[] = [];

        const tree = await snapshotWorktreeTreeForStore(storeContext(calls), repo);

        expect(calls[0].args.slice(0, 2)).to.deep.equal(['read-tree', 'HEAD']);
        expect(tree).to.match(/^[0-9a-f]{40}$/);
        expectCompleteTree(tree!);
    });
});
