// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapGitReviewEndpoint } from './qaap-git-review-endpoint';
import type { QaapGitChangesResponse } from '@theia/qaap-shared-core/lib/common/qaap-git-review';

/** Text files at most this long are read whole and counted; the diff endpoint refuses anything larger. */
const LARGE_FILE_BYTES = 2_500_000;
const SMALL_TEXT_FILES = 900;
const MEDIUM_TEXT_FILES = 200;
const BINARY_FILES = 90;
const LARGE_TEXT_FILES = 10;
const TRACKED_FILES = 30;
const STAGED_TRACKED_FILES = 5;

interface ChangesResult {
    statusCode: number;
    body: unknown;
}

/**
 * Test seam: runs the `/changes` handler without express or DI, and counts every git invocation so a spec can
 * pin how many git processes one read starts.
 */
class ChangesReadGitReviewEndpoint extends QaapGitReviewEndpoint {
    gitCalls = 0;
    ownsRoot = true;

    constructor() {
        super();
        // The ownership guard is bound by DI; this spec only needs its answer.
        Object.assign(this, {
            auth: {
                assertWorkspacePathOwned: (_req: unknown, res: { status(code: number): { json(body: unknown): void } }): boolean => {
                    if (!this.ownsRoot) {
                        res.status(403).json({ error: 'not owned' });
                        return false;
                    }
                    return true;
                },
            },
        });
    }

    protected override git(root: string, args: string[]): Promise<string> {
        this.gitCalls++;
        return super.git(root, args);
    }

    async readChanges(root: string): Promise<ChangesResult> {
        const result: ChangesResult = { statusCode: 200, body: undefined };
        const res = {
            status(code: number): unknown {
                result.statusCode = code;
                return res;
            },
            json(payload: unknown): unknown {
                result.body = payload;
                return res;
            },
        };
        await (this as unknown as { handleChanges(req: unknown, res: unknown): Promise<void> }).handleChanges({ query: { root } }, res);
        return result;
    }
}

/** Line count that git's numstat reports for a text file: a final line without a newline still counts. */
function expectedTextLines(content: Buffer): number {
    if (content.length === 0) {
        return 0;
    }
    let newlines = 0;
    for (const byte of content) {
        if (byte === 0x0a) {
            newlines++;
        }
    }
    return content[content.length - 1] === 0x0a ? newlines : newlines + 1;
}

/** Expected added-line count of an untracked entry, by the fixture's naming scheme. */
function expectedUntrackedAdds(repo: string, file: string): number {
    if (file.startsWith('small-') || file.startsWith('medium-')) {
        return expectedTextLines(fs.readFileSync(path.join(repo, file)));
    }
    // Binary (git reports "-"), very large (above the diff limit) and a symlink (metadata only): no counted lines.
    return 0;
}

function gitOutput(repo: string, args: string[]): string {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

describe('qaap-git-review /changes read (1200 untracked files)', function (): void {
    this.timeout(120_000);

    let repo: string;
    let outside: string;
    let symlinkAvailable = false;
    const endpoint = new ChangesReadGitReviewEndpoint();

    before(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-changes-read-'));
        outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-changes-outside-'));
        gitOutput(repo, ['init', '-q']);
        gitOutput(repo, ['config', 'user.email', 'spec@qaap.test']);
        gitOutput(repo, ['config', 'user.name', 'qaap spec']);
        for (let index = 0; index < TRACKED_FILES; index++) {
            fs.writeFileSync(path.join(repo, `tracked-${index}.txt`), 'one\ntwo\n');
        }
        gitOutput(repo, ['add', '-A']);
        gitOutput(repo, ['commit', '-qm', 'init']);
        for (let index = 0; index < TRACKED_FILES; index++) {
            fs.appendFileSync(path.join(repo, `tracked-${index}.txt`), 'three\n');
        }
        for (let index = 0; index < STAGED_TRACKED_FILES; index++) {
            gitOutput(repo, ['add', `tracked-${index}.txt`]);
        }
        for (let index = 0; index < SMALL_TEXT_FILES; index++) {
            const lines = (index % 40) + 1;
            const body = Array.from({ length: lines }, (_, line) => `small ${index} line ${line}`).join('\n');
            // Every seventh file ends without a newline: the last line still counts.
            fs.writeFileSync(path.join(repo, `small-${index}.txt`), index % 7 === 0 ? body : `${body}\n`);
        }
        for (let index = 0; index < MEDIUM_TEXT_FILES; index++) {
            const lines = 300 + (index % 1200);
            fs.writeFileSync(path.join(repo, `medium-${index}.txt`), `${Array.from({ length: lines }, (_, line) => `medium ${index} line ${line}`).join('\n')}\n`);
        }
        for (let index = 0; index < BINARY_FILES; index++) {
            const bytes = Buffer.alloc(4096 + index * 512, 0x0a);
            // A NUL byte early on makes git treat the file as binary, whatever else it contains.
            bytes[10] = 0;
            fs.writeFileSync(path.join(repo, `binary-${index}.bin`), bytes);
        }
        const largeRow = 'row\n';
        for (let index = 0; index < LARGE_TEXT_FILES; index++) {
            fs.writeFileSync(path.join(repo, `large-${index}.log`), largeRow.repeat(LARGE_FILE_BYTES / largeRow.length));
        }
        fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\nthe\nrepository\n');
        try {
            fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(repo, 'link-outside.txt'));
            symlinkAvailable = true;
        } catch {
            // Windows may refuse symlinks without Developer Mode; the symlink case is then skipped.
        }
    });

    after(() => {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
    });

    /** Paths in the order `git status` reports them, which is the order the endpoint must keep. */
    function statusPaths(): string[] {
        return gitOutput(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
            .split('\0')
            .filter(entry => entry.length >= 4)
            .map(entry => entry.slice(3));
    }

    it('keeps the file order, the fields and the staged flags of git status', async () => {
        endpoint.ownsRoot = true;
        const result = await endpoint.readChanges(repo);
        expect(result.statusCode).to.equal(200);
        const body = result.body as QaapGitChangesResponse;
        expect(body.files.map(file => file.path)).to.deep.equal(statusPaths());
        const staged = body.files.filter(file => file.staged).map(file => file.path);
        expect(staged.sort()).to.deep.equal(Array.from({ length: STAGED_TRACKED_FILES }, (_, index) => `tracked-${index}.txt`).sort());
        for (const file of body.files) {
            expect(file.dels).to.equal(0);
            if (file.path.startsWith('tracked-')) {
                expect(file.adds).to.equal(1);
                expect(file.status).to.equal('M');
            } else {
                expect(file.status).to.equal('U');
                expect(file.staged).to.equal(false);
            }
        }
    });

    it('counts the lines of normal untracked text files exactly', async () => {
        const result = await endpoint.readChanges(repo);
        const files = (result.body as QaapGitChangesResponse).files;
        const byPath = new Map(files.map(file => [file.path, file]));
        for (const file of files.filter(entry => entry.status === 'U' && /^(small|medium)-/.test(entry.path))) {
            expect(file.adds, file.path).to.equal(expectedUntrackedAdds(repo, file.path));
        }
        expect(byPath.get('small-0.txt')?.adds).to.equal(expectedTextLines(fs.readFileSync(path.join(repo, 'small-0.txt'))));
        expect(byPath.get('small-7.txt')?.adds).to.equal(expectedTextLines(fs.readFileSync(path.join(repo, 'small-7.txt'))));
    });

    it('matches git numstat for a sample of untracked text files', function (): void {
        this.timeout(20_000);
        for (const file of ['small-0.txt', 'small-7.txt', 'small-39.txt', 'medium-0.txt', 'medium-199.txt']) {
            // `diff --no-index` exits 1 whenever the files differ, so read stdout without treating the status as an error.
            const numstat = spawnSync('git', ['diff', '--no-index', '--numstat', '--', '/dev/null', file], { cwd: repo, encoding: 'utf8' }).stdout.split('\t');
            expect(Number(numstat[0]), file).to.equal(expectedUntrackedAdds(repo, file));
        }
    });

    it('counts binary, very large and symlinked untracked files as 0 lines, like git numstat for binary', async () => {
        const body = (await endpoint.readChanges(repo)).body as QaapGitChangesResponse;
        const special = body.files.filter(file => /^(binary|large)-/.test(file.path) || file.path === 'link-outside.txt');
        expect(special.length).to.equal(BINARY_FILES + LARGE_TEXT_FILES + (symlinkAvailable ? 1 : 0));
        for (const file of special) {
            expect(file.adds, file.path).to.equal(0);
            expect(file.dels, file.path).to.equal(0);
        }
    });

    it('refuses a root the caller does not own before running git', async () => {
        const refused = new ChangesReadGitReviewEndpoint();
        refused.ownsRoot = false;
        const before = refused.gitCalls;
        const result = await refused.readChanges(repo);
        expect(result.statusCode).to.equal(403);
        expect(refused.gitCalls).to.equal(before);
    });

    it('runs identical concurrent reads at most twice: the first, and one shared by the rest', async () => {
        const single = new ChangesReadGitReviewEndpoint();
        const first = await single.readChanges(repo);
        const singleCalls = single.gitCalls;
        const concurrent = new ChangesReadGitReviewEndpoint();
        const results = await Promise.all(Array.from({ length: 5 }, () => concurrent.readChanges(repo)));
        // Each request still checks its own root with one `rev-parse` before it may join; only the reads themselves are shared.
        expect(concurrent.gitCalls).to.equal(2 * singleCalls + 3);
        for (const result of results) {
            expect(result.body).to.deep.equal(first.body);
        }
    });

    it('never answers with a read that started before the request', async () => {
        const reader = new ChangesReadGitReviewEndpoint();
        const collect = reader['collectChanges'].bind(reader);
        const added = path.join(repo, 'added-during-first-read.txt');
        let second: ReturnType<typeof reader.readChanges> | undefined;
        reader['collectChanges'] = async (root: string, baseCommit: string | undefined) => {
            const response = await collect(root, baseCommit);
            if (!second) {
                // The first read is done collecting but has not answered yet: a file changes and the list is asked for again.
                fs.writeFileSync(added, 'new\n');
                second = reader.readChanges(repo);
                await new Promise(resolve => setTimeout(resolve, 200));
            }
            return response;
        };
        try {
            const first = (await reader.readChanges(repo)).body as QaapGitChangesResponse;
            const next = (await second!).body as QaapGitChangesResponse;
            expect(first.files.some(file => file.path === 'added-during-first-read.txt')).to.equal(false);
            expect(next.files.some(file => file.path === 'added-during-first-read.txt')).to.equal(true);
        } finally {
            fs.rmSync(added, { force: true });
        }
    });

    it('does not reuse a read that has already settled', async () => {
        const reader = new ChangesReadGitReviewEndpoint();
        const before = (await reader.readChanges(repo)).body as QaapGitChangesResponse;
        const added = path.join(repo, 'added-after-first-read.txt');
        fs.writeFileSync(added, 'new\n');
        try {
            const after = (await reader.readChanges(repo)).body as QaapGitChangesResponse;
            expect(after.files.length).to.equal(before.files.length + 1);
            expect(after.files.some(file => file.path === 'added-after-first-read.txt')).to.equal(true);
        } finally {
            fs.rmSync(added, { force: true });
        }
    });

    it('benchmark: reads the 1231-entry change list (QAAP_GIT_REVIEW_BENCH=1)', async function (): Promise<void> {
        if (process.env.QAAP_GIT_REVIEW_BENCH !== '1') {
            this.skip();
        }
        const runs: number[] = [];
        let callsPerRead = 0;
        for (let run = 0; run < 3; run++) {
            const bench = new ChangesReadGitReviewEndpoint();
            const started = performance.now();
            await bench.readChanges(repo);
            runs.push(performance.now() - started);
            callsPerRead = bench.gitCalls;
        }
        runs.sort((a, b) => a - b);
        const concurrentEndpoint = new ChangesReadGitReviewEndpoint();
        const concurrentStarted = performance.now();
        await Promise.all(Array.from({ length: 5 }, () => concurrentEndpoint.readChanges(repo)));
        const concurrentMs = performance.now() - concurrentStarted;
        console.log(`[bench] /changes 1 read: median ${runs[1].toFixed(0)} ms (runs ${runs.map(ms => ms.toFixed(0)).join(', ')}), git calls ${callsPerRead}`);
        console.log(`[bench] /changes 5 concurrent reads: ${concurrentMs.toFixed(0)} ms, git calls ${concurrentEndpoint.gitCalls}`);
    });
});
