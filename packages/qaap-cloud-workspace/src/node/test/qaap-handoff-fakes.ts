// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { QaapAgentConversation } from '../../common/qaap-agent-conversation';

/** Shared fakes for the handoff specs: real git repositories, a minimal conversation store and worktree service. */

export function runGit(cwd: string, args: string[], options: { env?: NodeJS.ProcessEnv; input?: string | Buffer; binary?: boolean } = {}):
    { status: number | null; stdout: string; stderr: string; stdoutBuffer: Buffer } {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...options.env },
        input: options.input,
        maxBuffer: 256 * 1024 * 1024,
    });
    const stdoutBuffer = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0);
    return { status: result.status, stdout: stdoutBuffer.toString('utf8'), stderr: result.stderr?.toString('utf8') ?? '', stdoutBuffer };
}

export function git(cwd: string, ...args: string[]): string {
    const result = runGit(cwd, args);
    if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    }
    return result.stdout.trim();
}

export function configureRepo(repo: string): void {
    git(repo, 'config', 'core.autocrlf', 'false');
    git(repo, 'config', 'user.name', 'Spec');
    git(repo, 'config', 'user.email', 'spec@example.com');
    git(repo, 'config', 'commit.gpgsign', 'false');
}

export function writeFile(repo: string, file: string, content: string): void {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
}

/** A bare "GitHub" remote, a desktop clone whose origin URL reads as GitHub, and a cloud clone. */
export interface QaapHandoffSpecRepos {
    readonly root: string;
    readonly bare: string;
    readonly local: string;
    readonly cloud: string;
    cleanup(): void;
}

export function createHandoffSpecRepos(prefix: string): QaapHandoffSpecRepos {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    const bare = path.join(root, 'origin.git');
    const local = path.join(root, 'local');
    const cloud = path.join(root, 'cloud');
    git(root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(root, 'init', '-q', '-b', 'main', local);
    configureRepo(local);
    writeFile(local, 'README.md', 'base\n');
    writeFile(local, 'src/app.ts', 'export const app = 1;\n');
    git(local, 'add', '-A');
    git(local, 'commit', '-q', '-m', 'base');
    git(local, 'remote', 'add', 'origin', bare);
    git(local, 'push', '-q', '-u', 'origin', 'main');
    git(local, 'remote', 'set-url', 'origin', 'https://github.com/octo/repo.git');
    git(root, 'clone', '-q', bare, cloud);
    configureRepo(cloud);
    return {
        root, bare, local, cloud,
        cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    };
}

/** The slice of `QaapAgentConversationStore` the handoff services use. */
export class FakeHandoffStore {
    readonly conversations = new Map<string, QaapAgentConversation>();
    readonly posted: Array<{ id: string; content: string }> = [];
    readonly cancelled: string[] = [];
    activeTasks = new Map<string, string[]>();
    readonly tenantSpawn = { runsAsAnotherIdentity: (): boolean => false };
    readonly taskRunner = { defaultAgent: (): string => 'claude' };

    get(id: string): QaapAgentConversation | undefined {
        return this.conversations.get(id);
    }

    upsertHandoffConversation(conversation: QaapAgentConversation): QaapAgentConversation {
        this.conversations.set(conversation.id, conversation);
        return conversation;
    }

    updateHandoffConversation(id: string, update: (current: QaapAgentConversation) => QaapAgentConversation): QaapAgentConversation | undefined {
        const conv = this.conversations.get(id);
        if (!conv) {
            return undefined;
        }
        const next = update(conv);
        this.conversations.set(id, next);
        return next;
    }

    async mutatingGit(cwd: string, args: string[], env?: NodeJS.ProcessEnv, _timeoutMs?: number,
        input?: string | Buffer): Promise<{ status: number | null; stdout: string; stderr: string }> {
        const result = runGit(cwd, args, { env, input });
        return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    }

    async mutatingGitBuffer(cwd: string, args: string[], _timeoutMs?: number, env?: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: Buffer; stderr: string }> {
        const result = runGit(cwd, args, { env });
        return { status: result.status, stdout: result.stdoutBuffer, stderr: result.stderr };
    }

    async readGit(cwd: string, args: readonly string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
        return this.mutatingGit(cwd, [...args]);
    }

    isDirectory(target: string): boolean {
        try {
            return fs.statSync(target).isDirectory();
        } catch {
            return false;
        }
    }

    isKnownAgentId(agentId: string): boolean {
        return agentId === 'claude' || agentId === 'codex';
    }

    getActiveTaskIdsForConversation(id: string): string[] {
        return this.activeTasks.get(id) ?? [];
    }

    postUserMessage(id: string, content: string): QaapAgentConversation {
        this.posted.push({ id, content });
        return this.conversations.get(id)!;
    }

    delete(id: string): boolean {
        return this.conversations.delete(id);
    }

    cancel(id: string): QaapAgentConversation | undefined {
        this.cancelled.push(id);
        this.activeTasks.delete(id);
        return this.updateHandoffConversation(id, conv => ({ ...conv, status: 'idle' }));
    }
}

/** `QaapConversationWorktreeService.create` for specs: a real `git worktree add` on a fresh branch. */
export class FakeWorktrees {
    count = 0;
    constructor(protected readonly root: string) { }

    async create(baseCwd: string, _ownerLogin?: string, base?: { ref?: string }): Promise<{ worktreePath: string; branch: string }> {
        const slug = `wt${++this.count}`;
        const worktreePath = path.join(this.root, `${path.basename(baseCwd)}-${slug}`);
        const branch = `qaap/worktree/${slug}`;
        git(baseCwd, 'worktree', 'add', '-q', '-b', branch, worktreePath, base?.ref ?? 'HEAD');
        configureRepo(worktreePath);
        return { worktreePath, branch };
    }
}

export function sampleConversation(cwd: string, overrides: Partial<QaapAgentConversation> = {}): QaapAgentConversation {
    return {
        id: 'conv-123',
        cwd,
        agentId: 'claude',
        title: 'Fix the login page',
        status: 'idle',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        ownerLogin: 'alice',
        messages: [
            { id: 'u1', role: 'user', content: 'Please fix it', createdAt: 1_700_000_000_000, taskId: 'task-local-1' },
            { id: 'a1', role: 'agent', content: 'Working on it', createdAt: 1_700_000_000_100, runActive: false },
        ],
        ...overrides,
    };
}
