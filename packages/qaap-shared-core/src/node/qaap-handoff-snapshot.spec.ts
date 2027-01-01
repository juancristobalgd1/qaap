// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    applyQaapHandoffSnapshotIntoWorktree,
    applyQaapReturnBundleLocally,
    createQaapHandoffSnapshot,
    createQaapHandoffSnapshotCommit,
    createQaapReturnBundle,
    importQaapHandoffBundle,
    previewQaapHandoffSnapshot,
    isQaapHandoffDeniedPath,
    normalizeQaapHandoffOmitPaths,
    parseDiffIndexZ,
    parseQaapGithubRepoIdentity,
    parseQaapHandoffBundle,
    parseQaapHandoffManifest,
    QaapHandoffError,
    qaapLocalHandoffGit,
    type QaapHandoffWorktreeFactory,
} from './qaap-handoff-snapshot';

const isWindows = process.platform === 'win32';
const CONV = 'conv-1';
type HandoffGitResult = Awaited<ReturnType<typeof qaapLocalHandoffGit>>;

function git(cwd: string, ...args: string[]): string {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    });
    if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    }
    return (result.stdout ?? '').trim();
}

function configure(repo: string): void {
    git(repo, 'config', 'core.autocrlf', 'false');
    git(repo, 'config', 'user.name', 'Spec');
    git(repo, 'config', 'user.email', 'spec@example.com');
    git(repo, 'config', 'commit.gpgsign', 'false');
}

function write(repo: string, file: string, content: string | Buffer): void {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
}

function read(repo: string, file: string): string {
    return fs.readFileSync(path.join(repo, file), 'utf8');
}

async function expectHandoffError(promise: Promise<unknown>, code: string): Promise<void> {
    try {
        await promise;
    } catch (error) {
        expect(error).to.be.instanceOf(QaapHandoffError);
        expect((error as QaapHandoffError).code).to.equal(code);
        return;
    }
    expect.fail(`expected ${code}`);
}

describe('qaap-handoff-snapshot helpers', () => {
    it('matches the agreed deny-list per path segment', () => {
        for (const denied of ['.env', '.env.local', 'apps/web/.env.production', 'cert.pem', 'tls/server.key', 'a.p12', 'id_rsa', 'home/id_ed25519.pub',
            '.npmrc', 'pkg/.netrc', 'credentials', 'credentials.json', '.aws/config', 'x/.aws/credentials', '.qaap-attachments/a.png']) {
            expect(isQaapHandoffDeniedPath(denied), denied).to.equal(true);
        }
        for (const denied of ['.git-credentials', 'py/.pypirc', '.yarnrc.yml', '.pgpass', 'certs/site.pfx', 'putty.ppk', 'android/release.jks',
            'app.keystore', '.docker/config.json', 'home/.kube/config', 'infra/prod.tfvars', 'infra/vars.tfvars.json', 'terraform.tfstate',
            'terraform.tfstate.backup', 'gnupg/secring.gpg']) {
            expect(isQaapHandoffDeniedPath(denied), denied).to.equal(true);
        }
        for (const allowed of ['src/env.ts', 'README.md', 'keys.ts', 'docs/aws.md', 'environment/index.ts', 'my_id.txt',
            'config.json', 'docker/config.json', 'kube/config', 'src/config', '.yarnrc', 'tfstate.md']) {
            expect(isQaapHandoffDeniedPath(allowed), allowed).to.equal(false);
        }
    });

    it('recognises GitHub remotes only', () => {
        expect(parseQaapGithubRepoIdentity('https://github.com/octo/repo.git')).to.equal('github:octo/repo');
        expect(parseQaapGithubRepoIdentity('https://x-access-token:abc@github.com/octo/repo')).to.equal('github:octo/repo');
        expect(parseQaapGithubRepoIdentity('git@github.com:octo/re.po.git')).to.equal('github:octo/re.po');
        expect(parseQaapGithubRepoIdentity('ssh://git@github.com/octo/repo.git')).to.equal('github:octo/repo');
        expect(parseQaapGithubRepoIdentity('https://gitlab.com/octo/repo.git')).to.equal(undefined);
        expect(parseQaapGithubRepoIdentity('https://github.com.evil.test/octo/repo.git')).to.equal(undefined);
        expect(parseQaapGithubRepoIdentity('/tmp/bare.git')).to.equal(undefined);
    });

    it('parses diff-index -z and bundle headers', () => {
        const entries = parseDiffIndexZ(`:100644 100755 ${'a'.repeat(40)} ${'b'.repeat(40)} M\0bin/run\0:000000 100644 ${'0'.repeat(40)} ${'c'.repeat(40)} A\0new file.txt\0`);
        expect(entries.map(entry => [entry.status, entry.path, entry.newMode])).to.deep.equal([['M', 'bin/run', '100755'], ['A', 'new file.txt', '100644']]);
        const bundle = Buffer.concat([Buffer.from(`# v2 git bundle\n-${'a'.repeat(40)} base\n${'b'.repeat(40)} refs/qaap/handoff/c/out\n\n`), Buffer.from('PACK')]);
        const parsed = parseQaapHandoffBundle(bundle);
        expect(parsed.prerequisites).to.deep.equal(['a'.repeat(40)]);
        expect(parsed.refs).to.deep.equal([{ sha: 'b'.repeat(40), name: 'refs/qaap/handoff/c/out' }]);
        expect(bundle.subarray(parsed.packOffset).toString()).to.equal('PACK');
        expect(() => parseQaapHandoffBundle(Buffer.from('not a bundle\n\n'))).to.throw(QaapHandoffError);
        expect(() => parseQaapHandoffBundle(Buffer.from('# v2 git bundle\n../etc/passwd\n\n'))).to.throw(QaapHandoffError);
    });

    it('validates manifests from the wire', () => {
        const ok = { repoIdentity: 'github:o/r', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), baseRef: 'main', snapshotSha: 'c'.repeat(40), excluded: ['.env', 3] };
        expect(parseQaapHandoffManifest(ok).excluded).to.deep.equal(['.env']);
        expect(() => parseQaapHandoffManifest({ ...ok, repoIdentity: 'gitlab:o/r' })).to.throw(QaapHandoffError);
        expect(() => parseQaapHandoffManifest({ ...ok, headSha: 'HEAD' })).to.throw(QaapHandoffError);
        expect(() => parseQaapHandoffManifest({ ...ok, baseRef: '../x' })).to.throw(QaapHandoffError);
    });
});

describe('qaap-handoff-snapshot against real repositories', function (): void {
    this.timeout(60_000);
    let root: string;
    let bare: string;
    let local: string;
    let cloud: string;
    let baseSha: string;
    let worktreeCount = 0;

    const createWorktree = (repo: string): QaapHandoffWorktreeFactory => async startSha => {
        const worktreePath = path.join(root, `wt-${++worktreeCount}`);
        git(repo, 'worktree', 'add', '--detach', '-q', worktreePath, startSha);
        return { worktreePath };
    };
    const ensureBaseFromBare = (repo: string) => async (): Promise<void> => {
        git(repo, 'fetch', '-q', bare, '+refs/heads/main:refs/remotes/origin/main');
    };

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-handoff-')));
        bare = path.join(root, 'origin.git');
        local = path.join(root, 'local');
        cloud = path.join(root, 'cloud');
        git(root, 'init', '-q', '--bare', '-b', 'main', bare);
        git(root, 'init', '-q', '-b', 'main', local);
        configure(local);
        write(local, 'README.md', 'base\n');
        write(local, 'src/keep.ts', 'export const keep = 1;\n');
        write(local, 'src/gone.ts', 'export const gone = 1;\n');
        write(local, '.gitignore', 'node_modules/\n');
        git(local, 'add', '-A');
        git(local, 'commit', '-q', '-m', 'base');
        git(local, 'remote', 'add', 'origin', bare);
        git(local, 'push', '-q', '-u', 'origin', 'main');
        // The remote looks like GitHub to the snapshot; fetches in this spec go to the bare repository explicitly.
        git(local, 'remote', 'set-url', 'origin', 'https://github.com/octo/repo.git');
        baseSha = git(local, 'rev-parse', 'HEAD');
        git(root, 'clone', '-q', bare, cloud);
        configure(cloud);
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it('round-trips untracked files, deletions, binaries, unpushed commits, exec bits and symlinks, without secrets', async () => {
        write(local, 'src/committed.ts', 'export const unpushed = true;\n');
        git(local, 'add', '-A');
        git(local, 'commit', '-q', '-m', 'unpushed');
        const headSha = git(local, 'rev-parse', 'HEAD');
        write(local, 'src/keep.ts', 'export const keep = 2;\n');
        fs.rmSync(path.join(local, 'src/gone.ts'));
        write(local, 'notes/new.txt', 'untracked\n');
        write(local, 'assets/logo.bin', Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]));
        write(local, '.env', 'SECRET=1\n');
        write(local, 'config/.aws/credentials', 'aws\n');
        write(local, 'node_modules/dep/index.js', 'ignored\n');
        if (!isWindows) {
            write(local, 'bin/run.sh', '#!/bin/sh\necho hi\n');
            fs.chmodSync(path.join(local, 'bin/run.sh'), 0o755);
            fs.symlinkSync('README.md', path.join(local, 'link.md'));
        }
        const statusBefore = git(local, 'status', '--porcelain');

        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV);
        expect(manifest.repoIdentity).to.equal('github:octo/repo');
        expect(manifest.branch).to.equal('main');
        expect(manifest.baseSha).to.equal(baseSha);
        expect(manifest.baseRef).to.equal('main');
        expect(manifest.headSha).to.equal(headSha);
        expect(manifest.excluded).to.have.members(['.env', 'config/.aws/credentials']);
        expect(manifest.skipped).to.deep.equal([]);
        expect(manifest.bytes).to.equal(bundle.length);
        // The local repository is untouched: same status, same HEAD, the snapshot kept under refs/qaap/handoff.
        expect(git(local, 'status', '--porcelain')).to.equal(statusBefore);
        expect(git(local, 'rev-parse', `refs/qaap/handoff/${CONV}/out`)).to.equal(manifest.snapshotSha);

        const target = await applyQaapHandoffSnapshotIntoWorktree({
            git: qaapLocalHandoffGit, repoRoot: cloud, bundle, manifest, conversationId: CONV,
            ensureBase: ensureBaseFromBare(cloud), createWorktree: createWorktree(cloud),
        });
        const wt = target.worktreePath;
        expect(git(wt, 'rev-parse', 'HEAD')).to.equal(headSha);
        expect(read(wt, 'src/committed.ts')).to.contain('unpushed');
        expect(read(wt, 'src/keep.ts')).to.equal('export const keep = 2;\n');
        expect(fs.existsSync(path.join(wt, 'src/gone.ts'))).to.equal(false);
        expect(read(wt, 'notes/new.txt')).to.equal('untracked\n');
        expect(fs.readFileSync(path.join(wt, 'assets/logo.bin'))).to.deep.equal(Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]));
        expect(fs.existsSync(path.join(wt, '.env'))).to.equal(false);
        expect(fs.existsSync(path.join(wt, 'config/.aws/credentials'))).to.equal(false);
        expect(fs.existsSync(path.join(wt, 'node_modules'))).to.equal(false);
        // Changes stay uncommitted, as they were on the desktop.
        const status = git(wt, 'status', '--porcelain');
        expect(status).to.match(/^ ?M src\/keep\.ts$/m);
        expect(status).to.match(/^ ?D src\/gone\.ts$/m);
        expect(status).to.match(/^\?\? notes\/$/m);
        if (!isWindows) {
            expect(fs.statSync(path.join(wt, 'bin/run.sh')).mode & 0o111).to.not.equal(0);
            expect(fs.lstatSync(path.join(wt, 'link.md')).isSymbolicLink()).to.equal(true);
            expect(fs.readlinkSync(path.join(wt, 'link.md'))).to.equal('README.md');
        }
        expect(git(cloud, 'for-each-ref', '--format=%(refname)', 'refs/qaap/')).to.equal(`refs/qaap/handoff/${CONV}/in`);
    });

    it('fetches the base from the remote only when the receiver lacks it', async () => {
        git(local, 'commit', '-q', '--allow-empty', '-m', 'remote-only');
        git(local, 'push', '-q', bare, 'main');
        git(local, 'fetch', '-q', bare, '+refs/heads/main:refs/remotes/origin/main');
        write(local, 'a.txt', 'a\n');
        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV);
        let fetched = 0;
        await applyQaapHandoffSnapshotIntoWorktree({
            git: qaapLocalHandoffGit, repoRoot: cloud, bundle, manifest, conversationId: CONV,
            ensureBase: async () => { fetched++; await ensureBaseFromBare(cloud)(); },
            createWorktree: createWorktree(cloud),
        });
        expect(fetched).to.equal(1);
    });

    it('skips files over the per-file cap and refuses bundles over the bundle cap', async () => {
        write(local, 'big.dat', 'x'.repeat(4096));
        write(local, 'small.txt', 'ok\n');
        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV, { maxFileBytes: 1024 });
        expect(manifest.skipped).to.deep.equal(['big.dat']);
        const target = await applyQaapHandoffSnapshotIntoWorktree({
            git: qaapLocalHandoffGit, repoRoot: cloud, bundle, manifest, conversationId: CONV,
            ensureBase: ensureBaseFromBare(cloud), createWorktree: createWorktree(cloud),
        });
        expect(fs.existsSync(path.join(target.worktreePath, 'big.dat'))).to.equal(false);
        expect(read(target.worktreePath, 'small.txt')).to.equal('ok\n');
        await expectHandoffError(createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV, { maxBundleBytes: 64 }), 'bundle_too_large');
    });

    it('keeps a tracked secret at its committed version instead of uploading the local edit', async () => {
        write(local, '.env.example', 'A=committed\n');
        git(local, 'add', '-A');
        git(local, 'commit', '-q', '-m', 'example env');
        git(local, 'push', '-q', bare, 'main');
        git(local, 'fetch', '-q', bare, '+refs/heads/main:refs/remotes/origin/main');
        write(local, '.env.example', 'A=local-secret\n');
        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV);
        expect(manifest.excluded).to.deep.equal(['.env.example']);
        const target = await applyQaapHandoffSnapshotIntoWorktree({
            git: qaapLocalHandoffGit, repoRoot: cloud, bundle, manifest, conversationId: CONV,
            ensureBase: ensureBaseFromBare(cloud), createWorktree: createWorktree(cloud),
        });
        expect(read(target.worktreePath, '.env.example')).to.equal('A=committed\n');
    });

    it('refuses a move whose unpushed commits contain a secret file, even one removed again later', async () => {
        write(local, '.env', 'TOKEN=1\n');
        git(local, 'add', '-f', '.env');
        git(local, 'commit', '-q', '-m', 'oops');
        git(local, 'rm', '-q', '--cached', '.env');
        git(local, 'commit', '-q', '-m', 'remove it again');
        try {
            await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV);
            expect.fail('expected secrets_in_unpushed_commits');
        } catch (error) {
            expect((error as QaapHandoffError).code).to.equal('secrets_in_unpushed_commits');
            expect((error as Error).message).to.contain('.env');
        }
        expect(git(local, 'for-each-ref', 'refs/qaap/')).to.equal('');
    });

    it('refuses files over the cap in unpushed commits (sender), and in a received pack (receiver)', async () => {
        write(local, 'big.dat', 'x'.repeat(4096));
        git(local, 'add', 'big.dat');
        git(local, 'commit', '-q', '-m', 'big file');
        await expectHandoffError(createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV, { maxFileBytes: 1024 }), 'bundle_too_large');
        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV);
        let worktrees = 0;
        await expectHandoffError(applyQaapHandoffSnapshotIntoWorktree({
            git: qaapLocalHandoffGit, repoRoot: cloud, bundle, manifest, conversationId: CONV, maxFileBytes: 1024,
            ensureBase: ensureBaseFromBare(cloud), createWorktree: async sha => { worktrees++; return createWorktree(cloud)(sha); },
        }), 'bundle_too_large');
        expect(worktrees).to.equal(0);
    });

    it('reports each oversized file in the unpushed commits with its size and the per-file limit', async () => {
        write(local, 'big/app.dmg', Buffer.alloc(3000, 1));
        write(local, 'big/anim.gif', Buffer.alloc(2000, 2));
        write(local, 'src/small.ts', 'export const small = 1;\n');
        git(local, 'add', '-A');
        git(local, 'commit', '-q', '-m', 'oops, binaries');
        try {
            await previewQaapHandoffSnapshot(qaapLocalHandoffGit, local, { maxFileBytes: 1024 });
            expect.fail('expected bundle_too_large');
        } catch (error) {
            const refusal = error as QaapHandoffError;
            expect(refusal.code).to.equal('bundle_too_large');
            expect(refusal.details.files).to.deep.equal([{ path: 'big/app.dmg', bytes: 3000 }, { path: 'big/anim.gif', bytes: 2000 }]);
            expect(refusal.details.limitBytes).to.equal(1024);
            expect(refusal.details.paths).to.deep.equal(['big/app.dmg', 'big/anim.gif']);
        }
    });

    it('"Move without these files" uploads everything else, never the omitted blobs, and leaves the local branch alone', async () => {
        write(local, 'big/app.dmg', Buffer.alloc(3000, 1));
        write(local, 'src/small.ts', 'export const small = 1;\n');
        git(local, 'add', '-A');
        git(local, 'commit', '-q', '-m', 'feature + an accidental binary');
        write(local, 'src/keep.ts', 'export const keep = 3;\n');
        write(local, 'README.md', 'base\nmore\n');
        git(local, 'add', 'README.md');
        git(local, 'commit', '-q', '-m', 'second unpushed commit');
        const headSha = git(local, 'rev-parse', 'HEAD');
        const bigSha = git(local, 'rev-parse', 'HEAD:big/app.dmg');
        const logBefore = git(local, 'log', '--format=%H', 'main');
        const statusBefore = git(local, 'status', '--porcelain');
        const options = { maxFileBytes: 1024, omitPaths: ['big/app.dmg'] };

        const preview = await previewQaapHandoffSnapshot(qaapLocalHandoffGit, local, options);
        expect(preview.omitted).to.deep.equal(['big/app.dmg']);
        expect(preview.commitsAsChanges).to.equal(true);
        expect(preview.unpushedCommits).to.equal(2);
        expect(preview.skipped).to.deep.equal([]);

        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV, options);
        // The upload sits on the pushed base; the user's commits did not travel as commits.
        expect(manifest.headSha).to.equal(baseSha);
        expect(manifest.skipped).to.deep.equal(['big/app.dmg']);
        expect(git(local, 'rev-parse', `${manifest.snapshotSha}^1`)).to.equal(baseSha);
        // Exactly the omitted path differs from the full snapshot: everything else travels.
        const changed = git(local, 'diff-tree', '-r', '--name-only', baseSha, manifest.snapshotSha).split('\n').sort();
        expect(changed).to.deep.equal(['README.md', 'src/keep.ts', 'src/small.ts']);
        // The bundle does not carry the omitted blob.
        const objects = git(local, 'rev-list', '--objects', manifest.snapshotSha, `^${baseSha}`);
        expect(objects).to.not.contain(bigSha);
        // Local branch, history, index and working tree untouched.
        expect(git(local, 'rev-parse', 'HEAD')).to.equal(headSha);
        expect(git(local, 'log', '--format=%H', 'main')).to.equal(logBefore);
        expect(git(local, 'status', '--porcelain')).to.equal(statusBefore);
        expect(fs.existsSync(path.join(local, 'big/app.dmg'))).to.equal(true);

        // The cloud gets the work as uncommitted changes on the base, without the binary.
        const target = await applyQaapHandoffSnapshotIntoWorktree({
            git: qaapLocalHandoffGit, repoRoot: cloud, bundle, manifest, conversationId: CONV, maxFileBytes: 1024,
            ensureBase: ensureBaseFromBare(cloud), createWorktree: createWorktree(cloud),
        });
        expect(git(target.worktreePath, 'rev-parse', 'HEAD')).to.equal(baseSha);
        expect(read(target.worktreePath, 'src/small.ts')).to.contain('small');
        expect(read(target.worktreePath, 'src/keep.ts')).to.equal('export const keep = 3;\n');
        expect(fs.existsSync(path.join(target.worktreePath, 'big/app.dmg'))).to.equal(false);
    });

    it('an omitted path that the pushed base already has keeps its pushed version in the cloud copy', async () => {
        write(local, 'README.md', Buffer.alloc(3000, 7));
        git(local, 'add', '-A');
        git(local, 'commit', '-q', '-m', 'huge readme');
        const { manifest } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV, { maxFileBytes: 1024, omitPaths: ['README.md'] });
        expect(git(local, 'rev-parse', `${manifest.snapshotSha}:README.md`)).to.equal(git(local, 'rev-parse', `${baseSha}:README.md`));
    });

    it('batches a large omit list while preserving the exact tree, bundle contents and local state', async function (): Promise<void> {
        this.timeout(120_000);
        for (let index = 0; index < 200; index++) {
            write(local, `many/file-${String(index).padStart(3, '0')}.txt`, `base ${index}\n`);
        }
        git(local, 'add', '-A');
        git(local, 'commit', '-q', '-m', 'large omit base');
        git(local, 'push', '-q', bare, 'main');
        git(local, 'fetch', '-q', bare, '+refs/heads/main:refs/remotes/origin/main');
        baseSha = git(local, 'rev-parse', 'HEAD');
        for (let index = 0; index < 200; index++) {
            write(local, `many/file-${String(index).padStart(3, '0')}.txt`, `changed ${index}\n`);
        }
        const omitPaths = Array.from({ length: 200 }, (_, index) => `many/file-${String(index).padStart(3, '0')}.txt`);
        const localHead = git(local, 'rev-parse', 'HEAD');
        const status = git(local, 'status', '--porcelain');
        let lsTreeCount = 0;
        const countedGit = async (cwd: string, args: string[], options?: Parameters<typeof qaapLocalHandoffGit>[2]): Promise<HandoffGitResult> => {
            if (args[0] === 'ls-tree') {
                lsTreeCount++;
                expect(args.length).to.be.lessThan(70, 'each bounded batch must fit Windows command line limits');
                expect(Buffer.byteLength(args.join('\0'), 'utf8')).to.be.lessThan(17 * 1024);
            }
            return qaapLocalHandoffGit(cwd, args, options);
        };

        const { manifest, bundle } = await createQaapHandoffSnapshot(countedGit, local, CONV, { omitPaths, now: () => 1700000000000 });

        expect(lsTreeCount).to.equal(4);
        expect(manifest.skipped).to.deep.equal(omitPaths);
        expect(git(local, 'diff-tree', '-r', '--name-only', baseSha, manifest.snapshotSha)).to.equal('');
        expect(git(local, 'rev-list', '--objects', manifest.snapshotSha, `^${baseSha}`)).not.to.contain('many/file-');
        expect(bundle.length).to.be.greaterThan(0);
        expect(git(local, 'rev-parse', 'HEAD')).to.equal(localHead);
        expect(git(local, 'status', '--porcelain')).to.equal(status);
        expect(fs.readFileSync(path.join(local, omitPaths[0]), 'utf8')).to.equal('changed 0\n');
    });

    it('cuts omit path batches at the byte limit before the path-count limit', async () => {
        const omitPaths = Array.from({ length: 8 }, (_, index) => `synthetic-${index}/${'é/'.repeat(699)}é`);
        const batchSizes: number[] = [];
        const countedGit = async (cwd: string, args: string[], options?: Parameters<typeof qaapLocalHandoffGit>[2]): Promise<HandoffGitResult> => {
            if (args[0] === 'ls-tree') {
                batchSizes.push(args.length - 4);
                expect(Buffer.byteLength(args.join('\0'), 'utf8')).to.be.lessThan(17 * 1024);
            }
            return qaapLocalHandoffGit(cwd, args, options);
        };

        const { manifest } = await createQaapHandoffSnapshot(countedGit, local, CONV, { omitPaths, now: () => 1700000000000 });

        expect(batchSizes).to.deep.equal([7, 1]);
        expect(manifest.skipped).to.deep.equal(omitPaths);
        expect(git(local, 'diff-tree', '-r', '--name-only', baseSha, manifest.snapshotSha)).to.equal('');
    });

    it('keeps individual pathspec behavior for absent paths, overlaps, odd names, Unicode, metacharacters and symlinks', async () => {
        const oddNames = ['-dash.txt', 'space name.txt', 'unicodé-雪.txt', 'meta[1].txt'];
        if (!isWindows) {
            oddNames.push('tab\tname.txt', 'meta*.txt');
        }
        for (const name of oddNames) {
            write(local, `odd/${name}`, `base ${name}\n`);
        }
        write(local, 'overlap/child.txt', 'base child\n');
        write(local, 'magic-target.txt', 'base magic\n');
        git(local, 'add', '-A');
        git(local, 'commit', '-q', '-m', 'odd path base');
        git(local, 'push', '-q', bare, 'main');
        git(local, 'fetch', '-q', bare, '+refs/heads/main:refs/remotes/origin/main');
        baseSha = git(local, 'rev-parse', 'HEAD');
        for (const name of oddNames) {
            write(local, `odd/${name}`, `changed ${name}\n`);
        }
        write(local, 'overlap/child.txt', 'changed child\n');
        write(local, 'magic-target.txt', 'changed magic\n');
        write(local, 'overlap/new-child.txt', 'new child\n');
        write(local, 'renamed-destination.txt', 'replacement for deleted source\n');
        fs.rmSync(path.join(local, 'src/gone.ts'));
        const omitPaths = ['odd/-dash.txt', 'odd/space name.txt', 'odd/unicodé-雪.txt', ':(literal)magic-target.txt', 'overlap',
            'overlap/child.txt', 'absent/new.txt', 'src/gone.ts'];
        omitPaths.push('odd/meta[1].txt');
        if (!isWindows) {
            omitPaths.push('odd/tab\tname.txt', 'odd/meta*.txt');
            fs.symlinkSync('README.md', path.join(local, 'odd/link -> readme'));
            omitPaths.push('odd/link -> readme');
        }
        const { manifest } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV, { omitPaths, now: () => 1700000000000 });
        expect(git(local, 'show', `${manifest.snapshotSha}:magic-target.txt`)).to.equal('changed magic');
        expect(git(local, 'show', `${manifest.snapshotSha}:overlap/child.txt`)).to.equal('base child');
        expect(git(local, 'show', `${manifest.snapshotSha}:overlap/new-child.txt`)).to.equal('new child');
        expect(git(local, 'show', `${manifest.snapshotSha}:odd/-dash.txt`)).to.equal('base -dash.txt');
        expect(git(local, 'show', `${manifest.snapshotSha}:odd/space name.txt`)).to.equal('base space name.txt');
        expect(git(local, 'show', `${manifest.snapshotSha}:odd/unicodé-雪.txt`)).to.equal('base unicodé-雪.txt');
        expect(git(local, 'show', `${manifest.snapshotSha}:odd/meta[1].txt`)).to.equal('base meta[1].txt');
        if (!isWindows) {
            expect(git(local, 'show', `${manifest.snapshotSha}:odd/meta*.txt`)).to.equal('base meta*.txt');
            expect(git(local, 'show', `${manifest.snapshotSha}:odd/tab\tname.txt`)).to.equal('base tab\tname.txt');
        }
        expect(git(local, 'show', `${manifest.snapshotSha}:src/gone.ts`)).to.equal('export const gone = 1;');
        expect(git(local, 'show', `${manifest.snapshotSha}:renamed-destination.txt`)).to.equal('replacement for deleted source');
        expect(spawnSync('git', ['cat-file', '-e', `${manifest.snapshotSha}:odd/link -> readme`], { cwd: local }).status).not.to.equal(0);
        expect(manifest.skipped).to.include('absent/new.txt');

        const reverseOrder = [...omitPaths];
        const childIndex = reverseOrder.indexOf('overlap/child.txt');
        const directoryIndex = reverseOrder.indexOf('overlap');
        [reverseOrder[childIndex], reverseOrder[directoryIndex]] = [reverseOrder[directoryIndex], reverseOrder[childIndex]];
        const reversed = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, 'conv-reversed', { omitPaths: reverseOrder, now: () => 1700000000000 });
        expect(git(local, 'rev-parse', `${reversed.manifest.snapshotSha}^{tree}`)).to.equal(git(local, 'rev-parse', `${manifest.snapshotSha}^{tree}`));
    });

    it('refuses a manifest whose owner or repository is a path component (`.` or `..`)', () => {
        const manifest = { repoIdentity: 'github:octo/repo', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), baseRef: 'main', snapshotSha: 'c'.repeat(40) };
        expect(parseQaapHandoffManifest(manifest).repoIdentity).to.equal('github:octo/repo');
        expect(parseQaapHandoffManifest({ ...manifest, repoIdentity: 'github:octo/.dot-repo' }).repoIdentity).to.equal('github:octo/.dot-repo');
        for (const repoIdentity of ['github:../repo', 'github:./repo', 'github:octo/..', 'github:octo/.', 'github:../..']) {
            expect(() => parseQaapHandoffManifest({ ...manifest, repoIdentity }), repoIdentity).to.throw();
        }
    });

    it('validates omitted paths from the client', () => {
        expect(normalizeQaapHandoffOmitPaths(['big/a.dmg', './b.gif', 'big/a.dmg', '/etc/passwd', '../x', 'a//b', 'c\u0000d', 3, '']))
            .to.deep.equal(['big/a.dmg', 'b.gif']);
    });

    it('refuses a repository without a remote base, or whose remote is not GitHub', async () => {
        const lonely = path.join(root, 'lonely');
        git(root, 'init', '-q', '-b', 'main', lonely);
        configure(lonely);
        write(lonely, 'a.txt', 'a\n');
        git(lonely, 'add', '-A');
        git(lonely, 'commit', '-q', '-m', 'a');
        // No remote at all: pushing cannot help, it needs a GitHub remote first.
        await expectHandoffError(createQaapHandoffSnapshot(qaapLocalHandoffGit, lonely, CONV), 'no_remote');
        // A GitHub remote that has nothing of this branch yet (empty repository, never fetched): push it first.
        git(lonely, 'remote', 'add', 'origin', 'https://github.com/octo/empty.git');
        await expectHandoffError(createQaapHandoffSnapshot(qaapLocalHandoffGit, lonely, CONV), 'no_remote_base');
        // The same with a remote that is not GitHub: pushing there would not make it movable.
        git(lonely, 'remote', 'set-url', 'origin', 'https://gitlab.com/octo/empty.git');
        await expectHandoffError(createQaapHandoffSnapshot(qaapLocalHandoffGit, lonely, CONV), 'not_github_remote');
        git(local, 'remote', 'set-url', 'origin', 'https://gitlab.com/octo/repo.git');
        await expectHandoffError(createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV), 'not_github_remote');
    });

    it('only imports bundles carrying the expected snapshot into refs/qaap/handoff', async () => {
        write(local, 'a.txt', 'a\n');
        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV);
        const source = `refs/qaap/handoff/${CONV}/out`;
        await expectHandoffError(importQaapHandoffBundle(qaapLocalHandoffGit, cloud, bundle, source, 'refs/heads/main', manifest.snapshotSha), 'bad_request');
        await expectHandoffError(importQaapHandoffBundle(qaapLocalHandoffGit, cloud, bundle, source, `refs/qaap/handoff/${CONV}/in`, baseSha), 'bundle_invalid');
        expect(git(cloud, 'for-each-ref', 'refs/qaap/')).to.equal('');
    });

    async function moveToCloud(): Promise<{ readonly wt: string; readonly snapshotSha: string; readonly headSha: string }> {
        write(local, 'src/keep.ts', 'export const keep = 2;\n');
        write(local, 'draft.md', 'draft\n');
        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV);
        const target = await applyQaapHandoffSnapshotIntoWorktree({
            git: qaapLocalHandoffGit, repoRoot: cloud, bundle, manifest, conversationId: CONV,
            ensureBase: ensureBaseFromBare(cloud), createWorktree: createWorktree(cloud),
        });
        configure(target.worktreePath);
        return { wt: target.worktreePath, snapshotSha: manifest.snapshotSha, headSha: manifest.headSha };
    }

    it('brings the cloud work back onto an unchanged local tree (fast path), including cloud commits', async () => {
        const moved = await moveToCloud();
        // The cloud agent commits one change and leaves another uncommitted, and deletes the draft.
        git(moved.wt, 'checkout', '-q', '-b', 'qaap/handoff/conv-1');
        write(moved.wt, 'src/cloud.ts', 'export const cloud = 1;\n');
        git(moved.wt, 'add', 'src/cloud.ts');
        git(moved.wt, 'commit', '-q', '-m', 'cloud commit');
        write(moved.wt, 'src/keep.ts', 'export const keep = 3;\n');
        fs.rmSync(path.join(moved.wt, 'draft.md'));
        const { manifest, bundle } = await createQaapReturnBundle(qaapLocalHandoffGit, moved.wt, CONV, moved.snapshotSha);
        expect(manifest.haveSha).to.equal(moved.snapshotSha);
        expect(manifest.headSha).to.equal(git(moved.wt, 'rev-parse', 'HEAD'));

        const result = await applyQaapReturnBundleLocally({
            git: qaapLocalHandoffGit, repoRoot: local, conversationId: CONV, bundle, returnManifest: manifest,
            movedHeadSha: moved.headSha, createWorktree: createWorktree(local),
        });
        expect(result.kind).to.equal('fast-forward');
        expect(git(local, 'rev-parse', 'HEAD')).to.equal(manifest.headSha);
        expect(git(local, 'symbolic-ref', '--short', 'HEAD')).to.equal('main');
        expect(read(local, 'src/cloud.ts')).to.equal('export const cloud = 1;\n');
        expect(read(local, 'src/keep.ts')).to.equal('export const keep = 3;\n');
        expect(fs.existsSync(path.join(local, 'draft.md'))).to.equal(false);
        expect(git(local, 'status', '--porcelain')).to.equal('M src/keep.ts');
    });

    it('never touches a local tree that changed after the move: the cloud work lands in a task worktree (conflict)', async () => {
        const moved = await moveToCloud();
        write(moved.wt, 'src/keep.ts', 'export const keep = 3;\n');
        const { manifest, bundle } = await createQaapReturnBundle(qaapLocalHandoffGit, moved.wt, CONV, moved.snapshotSha);
        write(local, 'src/keep.ts', 'export const keep = 99;\n');
        const statusBefore = git(local, 'status', '--porcelain');

        const result = await applyQaapReturnBundleLocally({
            git: qaapLocalHandoffGit, repoRoot: local, conversationId: CONV, bundle, returnManifest: manifest,
            movedHeadSha: moved.headSha, createWorktree: createWorktree(local),
        });
        expect(result.kind).to.equal('conflict');
        expect(read(local, 'src/keep.ts')).to.equal('export const keep = 99;\n');
        expect(git(local, 'status', '--porcelain')).to.equal(statusBefore);
        if (result.kind === 'conflict') {
            expect(read(result.worktreePath, 'src/keep.ts')).to.equal('export const keep = 3;\n');
            expect(read(result.worktreePath, 'draft.md')).to.equal('draft\n');
        }
    });

    it('replaces untouched post-sync local edits by the cloud result (replaceLocalEditsSince), only on the snapshot-covered paths', async () => {
        const moved = await moveToCloud();
        write(moved.wt, 'src/keep.ts', 'export const keep = 3;\n');
        const { manifest, bundle } = await createQaapReturnBundle(qaapLocalHandoffGit, moved.wt, CONV, moved.snapshotSha);
        // The agent kept editing after the last sync; an ignored file and a secret sit in the tree too.
        write(local, '.git/info/exclude', 'cache.log\n');
        write(local, 'src/late.ts', 'late\n');
        write(local, 'draft.md', 'edited later\n');
        write(local, 'cache.log', 'ignored\n');
        write(local, '.env', 'TOKEN=1\n');
        const suspended = await createQaapHandoffSnapshotCommit(qaapLocalHandoffGit, local);
        git(local, 'update-ref', `refs/qaap/handoff/${CONV}/suspended`, suspended.snapshotSha);
        const result = await applyQaapReturnBundleLocally({
            git: qaapLocalHandoffGit, repoRoot: local, conversationId: CONV, bundle, returnManifest: manifest,
            movedHeadSha: moved.headSha, createWorktree: createWorktree(local), replaceLocalEditsSince: suspended.snapshotSha,
        });
        expect(result).to.deep.equal({ kind: 'fast-forward', replacedLocalEdits: true });
        expect(read(local, 'src/keep.ts')).to.equal('export const keep = 3;\n');
        expect(read(local, 'draft.md')).to.equal('draft\n');
        expect(fs.existsSync(path.join(local, 'src/late.ts'))).to.equal(false);
        expect(read(local, 'cache.log')).to.equal('ignored\n');
        expect(read(local, '.env')).to.equal('TOKEN=1\n');
        expect(git(local, 'rev-parse', `refs/qaap/handoff/${CONV}/suspended`)).to.equal(suspended.snapshotSha);
        expect(git(local, 'show', `${suspended.snapshotSha}:src/late.ts`)).to.equal('late');
    });

    it('does not replace anything when the tree or HEAD changed since the suspend snapshot, or when it is not a snapshot of this tree', async () => {
        const moved = await moveToCloud();
        write(moved.wt, 'src/keep.ts', 'export const keep = 3;\n');
        const { manifest, bundle } = await createQaapReturnBundle(qaapLocalHandoffGit, moved.wt, CONV, moved.snapshotSha);
        write(local, 'src/late.ts', 'late\n');
        const suspended = await createQaapHandoffSnapshotCommit(qaapLocalHandoffGit, local);
        write(local, 'src/late.ts', 'late, then edited after waking\n');
        const apply = (replaceLocalEditsSince: string): ReturnType<typeof applyQaapReturnBundleLocally> => applyQaapReturnBundleLocally({
            git: qaapLocalHandoffGit, repoRoot: local, conversationId: CONV, bundle, returnManifest: manifest,
            movedHeadSha: moved.headSha, createWorktree: createWorktree(local), replaceLocalEditsSince,
        });
        const conflict = await apply(suspended.snapshotSha);
        expect(conflict.kind).to.equal('conflict');
        expect(read(local, 'src/late.ts')).to.equal('late, then edited after waking\n');
        // Garbage and unknown shas are refused the same way, never throw, never touch the tree.
        expect((await apply('0'.repeat(40))).kind).to.equal('conflict');
        expect((await apply('not-a-sha')).kind).to.equal('conflict');
        expect(read(local, 'src/late.ts')).to.equal('late, then edited after waking\n');
    });

    it('returns an empty bundle when the cloud changed nothing, and applies it as a no-op fast path', async () => {
        write(local, 'draft.md', 'draft\n');
        const now = (): number => 1_800_000_000_000;
        const { manifest, bundle } = await createQaapHandoffSnapshot(qaapLocalHandoffGit, local, CONV, { now });
        const target = await applyQaapHandoffSnapshotIntoWorktree({
            git: qaapLocalHandoffGit, repoRoot: cloud, bundle, manifest, conversationId: CONV,
            ensureBase: ensureBaseFromBare(cloud), createWorktree: createWorktree(cloud),
        });
        const back = await createQaapReturnBundle(qaapLocalHandoffGit, target.worktreePath, CONV, manifest.snapshotSha, { now });
        expect(back.manifest.snapshotSha).to.equal(manifest.snapshotSha);
        expect(back.bundle.length).to.equal(0);
        const result = await applyQaapReturnBundleLocally({
            git: qaapLocalHandoffGit, repoRoot: local, conversationId: CONV, bundle: back.bundle, returnManifest: back.manifest,
            movedHeadSha: manifest.headSha, createWorktree: createWorktree(local),
        });
        expect(result.kind).to.equal('fast-forward');
        expect(read(local, 'draft.md')).to.equal('draft\n');
    });

    it('refuses to build a return bundle the desktop would reject (a cloud commit over the per-file cap): return_too_large, no return ref', async () => {
        const moved = await moveToCloud();
        git(moved.wt, 'checkout', '-q', '-b', 'qaap/handoff/conv-1');
        // Highly compressible: tiny in the bundle, over the cap once inflated.
        write(moved.wt, 'assets/big.bin', 'a'.repeat(4096));
        git(moved.wt, 'add', 'assets/big.bin');
        git(moved.wt, 'commit', '-q', '-m', 'cloud adds a large file');
        await expectHandoffError(createQaapReturnBundle(qaapLocalHandoffGit, moved.wt, CONV, moved.snapshotSha, { maxFileBytes: 1024 }), 'return_too_large');
        await expectHandoffError(createQaapReturnBundle(qaapLocalHandoffGit, moved.wt, CONV, moved.snapshotSha, { maxInflatedBytes: 1024 }), 'return_too_large');
        expect(spawnSync('git', ['rev-parse', '--verify', '-q', 'refs/qaap/handoff/conv-1/return'], { cwd: moved.wt }).status).to.not.equal(0);
        // Under the caps the same work travels.
        const { manifest } = await createQaapReturnBundle(qaapLocalHandoffGit, moved.wt, CONV, moved.snapshotSha);
        expect(manifest.headSha).to.equal(git(moved.wt, 'rev-parse', 'HEAD'));
    });

    it('treats a local commit made after the move as a conflict too', async () => {
        const moved = await moveToCloud();
        const { manifest, bundle } = await createQaapReturnBundle(qaapLocalHandoffGit, moved.wt, CONV, moved.snapshotSha);
        git(local, 'add', '-A');
        git(local, 'commit', '-q', '-m', 'local after move');
        const result = await applyQaapReturnBundleLocally({
            git: qaapLocalHandoffGit, repoRoot: local, conversationId: CONV, bundle, returnManifest: manifest,
            movedHeadSha: moved.headSha, createWorktree: createWorktree(local),
        });
        expect(result.kind).to.equal('conflict');
        expect(git(local, 'log', '-1', '--format=%s')).to.equal('local after move');
    });
});
