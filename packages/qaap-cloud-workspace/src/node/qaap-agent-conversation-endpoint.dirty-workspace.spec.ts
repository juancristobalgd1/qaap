// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapAgentConversationEndpoint } from './qaap-agent-conversation-endpoint';
import { QaapDefaultBranchSyncService } from './qaap-default-branch-sync-service';
import { localGitRead } from './qaap-agent-conversation-store-git';

interface FakeRes {
    statusCode: number;
    body: unknown;
    status(code: number): FakeRes;
    json(payload: unknown): FakeRes;
}

const fakeRes = (): FakeRes => ({
    statusCode: 200,
    body: undefined,
    status(code: number): FakeRes { this.statusCode = code; return this; },
    json(payload: unknown): FakeRes { this.body = payload; return this; },
});

/**
 * Create requests against a real temporary git repository whose uncommitted edit stands in for the
 * user's own changes. The store is a stub; the worktree seam runs real `git worktree add`.
 */
describe('QaapAgentConversationEndpoint create on a dirty shared workspace', function (): void {
    this.timeout(20_000);

    let repo: string;
    let worktreeRoot: string;
    let savedMode: string | undefined;
    let created: number;
    let worktreeCreates: number;

    const git = (args: string[], cwd: string = repo): string => execFileSync(
        'git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' },
    ).trim();

    function build(options: { failGit?: boolean } = {}): QaapAgentConversationEndpoint {
        const conversations = new Map<string, Record<string, unknown>>();
        const endpoint = Object.create(QaapAgentConversationEndpoint.prototype) as QaapAgentConversationEndpoint;
        Object.assign(endpoint, {
            clientRequestDedup: new Map<string, { conversationId: string; at: number }>(),
            recentTextCreates: new Map(),
            clientRequestInFlight: new Set<string>(),
            repoClaims: new Map<string, number>(),
            store: {
                taskRunner: { defaultAgentFresh: async () => 'opencode', defaultAgent: () => 'opencode' },
                conversations,
                get: (id: string) => conversations.get(id),
                getActiveTaskIdsForConversation: () => [],
                readGit: (cwd: string, args: readonly string[]) => options.failGit
                    ? Promise.resolve({ status: null, stdout: '', stderr: 'simulated failure', timedOut: true })
                    : localGitRead(cwd, args),
                create: (req: { cwd: string; message?: string }, ownerLogin?: string) => {
                    created += 1;
                    const conv = { ...req, id: `conv-${created}`, ownerLogin };
                    conversations.set(conv.id, conv);
                    return conv;
                },
            },
            worktrees: {
                create: async (cwd: string, _login: string, base?: { ref?: string }) => {
                    worktreeCreates += 1;
                    const worktreePath = path.join(worktreeRoot, `wt-${worktreeCreates}`);
                    const branch = `qaap/worktree/${worktreeCreates}`;
                    git(['worktree', 'add', '-q', '-b', branch, worktreePath, base?.ref ?? 'HEAD'], cwd);
                    return { worktreePath, branch };
                },
            },
            auth: {
                authenticate: () => ({ kind: 'authenticated', userLogin: 'alice' }),
                resolveUserLogin: () => 'alice',
                resolveOwnedRepositoryCwd: (_ctx: unknown, cwd: string) => ({ kind: 'ok', cwd }),
                ownsWorkspacePath: () => true,
                denyForbidden: () => false,
            },
            requireAuth: () => ({ kind: 'authenticated', userLogin: 'alice' }),
        });
        const branchSync = new QaapDefaultBranchSyncService();
        Object.assign(branchSync, {
            tenantSpawn: {
                wrapGitForTenant: (cwd: string, args: readonly string[]) => ({ file: 'git', args: ['-C', cwd, ...args] }),
                prepareTenantIsolation: () => undefined,
            },
        });
        Object.assign(endpoint, { branchSync });
        return endpoint;
    }

    let uniqueSeq = 0;
    async function create(endpoint: QaapAgentConversationEndpoint, body: Record<string, unknown>): Promise<FakeRes> {
        const res = fakeRes();
        uniqueSeq += 1;
        await (endpoint as unknown as { handleCreate(req: unknown, res: unknown): Promise<void> })
            .handleCreate({ body: { cwd: repo, message: `dirty case ${uniqueSeq}`, ...body } }, res);
        return res;
    }

    beforeEach(() => {
        savedMode = process.env.QAAP_TASK_ISOLATION;
        delete process.env.QAAP_TASK_ISOLATION;
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-dirty-create-'));
        worktreeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-dirty-wt-'));
        git(['init', '-q']);
        git(['config', 'user.email', 'spec@qaap.test']);
        git(['config', 'user.name', 'qaap spec']);
        fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
        git(['add', '-A']);
        git(['commit', '-qm', 'init']);
        created = 0;
        worktreeCreates = 0;
    });

    afterEach(() => {
        if (savedMode === undefined) {
            delete process.env.QAAP_TASK_ISOLATION;
        } else {
            process.env.QAAP_TASK_ISOLATION = savedMode;
        }
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(worktreeRoot, { recursive: true, force: true });
    });

    it('keeps untracked project files in place when the initial commit is empty', async () => {
        git(['init', '-q', '-b', 'main'], worktreeRoot);
        git(['-c', 'user.email=spec@qaap.test', '-c', 'user.name=spec', 'commit', '-q', '--allow-empty', '-m', 'Initial commit'], worktreeRoot);
        const file = path.join(worktreeRoot, 'app.txt');
        fs.writeFileSync(file, 'local project');
        const res = await create(build(), { cwd: worktreeRoot, isolation: 'auto', autoBranch: 'clean' });
        expect(res.statusCode).to.equal(201);
        expect(res.body).to.deep.include({ cwd: worktreeRoot });
        expect(worktreeCreates).to.equal(0);
        expect(fs.readFileSync(file, 'utf8')).to.equal('local project');
        expect(git(['status', '--porcelain'], worktreeRoot)).to.equal('?? app.txt');
    });

    const publishedBranch = (): void => {
        git(['branch', '-m', 'main']);
        git(['init', '-q', '--bare', '-b', 'main', worktreeRoot]);
        git(['remote', 'add', 'origin', worktreeRoot]);
        git(['push', '-q', 'origin', 'main']);
        git(['switch', '-qc', 'previous']);
        git(['push', '-qu', 'origin', 'previous']);
    };

    for (const active of [false, true]) {
        for (const layout of ['develop', 'ambiguous', 'unborn']) {
            it(`keeps automatic isolation without a known default (${layout}, active: ${active})`, async () => {
                git(['branch', '-m', 'develop']);
                if (layout === 'ambiguous') {
                    git(['branch', 'main']);
                    git(['branch', 'master']);
                } else if (layout === 'unborn') {
                    git(['switch', '--orphan', 'empty']);
                }
                const endpoint = build();
                Object.assign(endpoint, { repoHasActiveThread: () => active });
                const res = await create(endpoint, { isolation: 'auto', autoBranch: 'clean' });
                expect(res.statusCode).to.equal(201);
                expect(created).to.equal(1);
                expect(worktreeCreates).to.equal(active ? 1 : 0);
                expect(git(['branch', '--show-current'])).to.equal(layout === 'unborn' ? 'empty' : 'develop');
                if (active && layout !== 'unborn') {
                    expect(git(['rev-parse', 'HEAD'], path.join(worktreeRoot, 'wt-1'))).to.equal(git(['rev-parse', 'HEAD']));
                } else {
                    expect(res.body).to.deep.include({ cwd: repo });
                }
            });
        }
    }

    it('rejects explicit isolation without a default branch', async () => {
        git(['branch', '-m', 'develop']);
        const res = await create(build(), { isolation: 'worktree', autoBranch: 'isolated' });
        expect(res.statusCode).to.equal(400);
        expect(created).to.equal(0);
    });

    for (const command of ['switch', 'merge']) {
        it(`does not start the agent after a failed ${command}`, async () => {
            publishedBranch();
            if (command === 'merge') {
                git(['commit', '-qm', 'upstream', '--allow-empty']);
                git(['push', '-q', 'origin', 'HEAD:main']);
            }
            const endpoint = build();
            const { branchSync } = endpoint as unknown as { branchSync: QaapDefaultBranchSyncService };
            let timeout: number | undefined;
            const run: QaapDefaultBranchSyncService['mutatingGit'] = branchSync['mutatingGit'].bind(branchSync);
            Object.assign(branchSync, {
                mutatingGit: async (...args: Parameters<typeof run>): Promise<string> => {
                    if (args[1][0] === command) {
                        timeout = args[3];
                        throw Object.assign(new Error('interrupted'), { killed: command === 'switch' });
                    }
                    return run(...args);
                },
            });
            const res = await create(endpoint, { isolation: 'auto', autoBranch: 'clean' });
            expect(res.statusCode).to.equal(400);
            expect(timeout).to.equal(40_000);
            expect((res.body as { error: string }).error).to.include('The task was not started');
            expect(created).to.equal(0);
        });
    }

    it('starts on main in the same folder only for an automatic first submit', async () => {
        publishedBranch();
        const endpoint = build();
        expect((await create(endpoint, { isolation: 'auto' })).statusCode).to.equal(201);
        expect(git(['branch', '--show-current'])).to.equal('previous');
        const res = await create(endpoint, { isolation: 'auto', autoBranch: 'clean' });
        expect(res.statusCode).to.equal(201);
        expect(res.body).to.deep.include({ cwd: repo, startedFrom: 'main' });
        expect(git(['branch', '--show-current'])).to.equal('main');
        expect(worktreeCreates).to.equal(0);
    });

    it('uses the rememberable file dialog on main and accepts the shared retry', async () => {
        git(['branch', '-m', 'main']);
        const endpoint = build();
        fs.writeFileSync(path.join(repo, 'README.md'), 'pending');
        for (const autoBranch of ['clean', 'editing']) {
            const res = await create(endpoint, { isolation: 'auto', autoBranch });
            expect(res.statusCode).to.equal(409);
            expect(res.body).to.deep.equal({ code: 'dirty_workspace', files: ['README.md'], total: 1 });
        }
        const accepted = await create(endpoint, { isolation: 'auto', acceptDirty: true });
        expect(accepted.statusCode).to.equal(201);
        expect(accepted.body).not.to.have.property('startedFrom');
        expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).to.equal('pending');
    });

    it('isolates an active project from refreshed main without prompting about pending edits', async () => {
        git(['branch', '-m', 'main']);
        const remote = path.join(worktreeRoot, 'origin.git');
        git(['init', '-q', '--bare', '-b', 'main', remote]);
        git(['remote', 'add', 'origin', remote]);
        git(['push', '-q', 'origin', 'main']);
        git(['switch', '-qc', 'previous']);
        git(['commit', '-qm', 'upstream', '--allow-empty']);
        const updated = git(['rev-parse', 'HEAD']);
        git(['push', '-q', 'origin', 'HEAD:main']);
        git(['commit', '-qm', 'private', '--allow-empty']);
        fs.writeFileSync(path.join(repo, 'README.md'), 'pending');
        const endpoint = build();
        Object.assign(endpoint, { repoHasActiveThread: () => true });
        const res = await create(endpoint, { isolation: 'auto', autoBranch: 'editing' });
        expect(res.statusCode).to.equal(201);
        expect(worktreeCreates).to.equal(1);
        expect(git(['rev-parse', 'HEAD'], path.join(worktreeRoot, 'wt-1'))).to.equal(updated);
        expect(git(['branch', '--show-current'])).to.equal('previous');
        expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).to.equal('pending');
    });

    it('asks on unsaved editor edits even with clean files and honors Continue here', async () => {
        const endpoint = build();
        git(['switch', '-qc', 'manual']);
        const res = await create(endpoint, { isolation: 'auto', autoBranch: 'editing' });
        expect(res.statusCode).to.equal(409);
        expect(res.body).to.deep.include({ branchChoice: true });
        expect(created).to.equal(0);
        expect((await create(endpoint, { isolation: 'none', acceptDirty: true })).statusCode).to.equal(201);
        expect(git(['branch', '--show-current'])).to.equal('manual');
    });

    it('does not prepare a branch outside Git', async () => {
        const res = await create(build(), { cwd: worktreeRoot, isolation: 'auto', autoBranch: 'clean' });
        expect(res.statusCode).to.equal(201);
        expect(fs.existsSync(path.join(worktreeRoot, '.git'))).to.equal(false);
    });

    it('answers 409 dirty_workspace and creates nothing when an auto task would share the dirty tree', async () => {
        fs.writeFileSync(path.join(repo, 'README.md'), 'user edit\n');
        const res = await create(build(), { isolation: 'auto' });
        expect(res.statusCode).to.equal(409);
        expect(res.body).to.deep.include({ code: 'dirty_workspace', total: 1 });
        expect((res.body as { files: string[] }).files).to.deep.equal(['README.md']);
        expect(created).to.equal(0);
        expect(worktreeCreates).to.equal(0);
    });

    it('creates the task in the shared tree when the client accepts the dirt', async () => {
        fs.writeFileSync(path.join(repo, 'README.md'), 'user edit\n');
        const res = await create(build(), { isolation: 'auto', acceptDirty: true });
        expect(res.statusCode).to.equal(201);
        expect(created).to.equal(1);
    });

    it('creates the task when the dirty check cannot run (unknown is not treated as dirty)', async () => {
        fs.writeFileSync(path.join(repo, 'README.md'), 'user edit\n');
        const res = await create(build({ failGit: true }), { isolation: 'auto' });
        expect(res.statusCode).to.equal(201);
        expect(created).to.equal(1);
    });

    it('creates the task in the shared tree without asking when the workspace is clean', async () => {
        const res = await create(build(), { isolation: 'auto' });
        expect(res.statusCode).to.equal(201);
        expect(worktreeCreates).to.equal(0);
    });

    it('isolates in a worktree and leaves the base checkout byte-identical', async () => {
        fs.writeFileSync(path.join(repo, 'README.md'), 'user edit\n');
        const before = fs.readFileSync(path.join(repo, 'README.md'));
        const res = await create(build(), { isolation: 'worktree' });
        expect(res.statusCode).to.equal(201);
        expect(worktreeCreates).to.equal(1);
        expect(fs.readFileSync(path.join(repo, 'README.md')).equals(before)).to.equal(true);
    });

    it('keeps the dirty check out of follow-up messages (guard: only the create path can answer 409 dirty_workspace)', () => {
        // Follow-ups post through handlePostMessage, never through handleCreate. A behavioural test
        // would need the full message pipeline; this guard fails if the check moves into that path.
        const proto = QaapAgentConversationEndpoint.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
        expect(proto.handlePostMessage.toString()).to.not.contain('readDirtyWorkspace');
        expect(proto.handleCreate.toString()).to.contain('readDirtyWorkspace');
    });

    it('isolates an auto task silently when QAAP_TASK_ISOLATION=dirty', async () => {
        process.env.QAAP_TASK_ISOLATION = 'dirty';
        fs.writeFileSync(path.join(repo, 'README.md'), 'user edit\n');
        const res = await create(build(), { isolation: 'auto' });
        expect(res.statusCode).to.equal(201);
        expect(worktreeCreates).to.equal(1);
    });
});
