// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QaapWorktreeGcContribution } from './qaap-worktree-gc';

const OLD_DATE = '2020-01-01T00:00:00Z';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The worktree GC with the users' retention choices. Every worktree is ten days old by mtime (older than the default
 * seven days) and its commit is from 2020, so only the owner's choice decides whether it is collected.
 */
describe('QaapWorktreeGcContribution.sweep with Git preferences', function (): void {
    this.timeout(20_000);

    let scratch: string;
    let baseRepo: string;
    let worktreesRoot: string;

    const env = {
        ...process.env,
        GIT_AUTHOR_NAME: 'gc-spec', GIT_AUTHOR_EMAIL: 'gc@spec',
        GIT_COMMITTER_NAME: 'gc-spec', GIT_COMMITTER_EMAIL: 'gc@spec',
        GIT_AUTHOR_DATE: OLD_DATE, GIT_COMMITTER_DATE: OLD_DATE,
    };
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env });

    beforeEach(() => {
        scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-gc-prefs-'));
        baseRepo = path.join(scratch, 'base');
        worktreesRoot = path.join(scratch, 'worktrees');
        fs.mkdirSync(baseRepo, { recursive: true });
        git(baseRepo, 'init', '-q');
        fs.writeFileSync(path.join(baseRepo, 'README.md'), 'hi');
        git(baseRepo, 'add', '.');
        git(baseRepo, 'commit', '-qm', 'init');
    });

    afterEach(() => {
        fs.rmSync(scratch, { recursive: true, force: true });
    });

    /** A clean worktree of `login` whose directory was last touched ten days ago. */
    const addWorktree = (login: string, slug: string): string => {
        const dir = path.join(worktreesRoot, login, slug);
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        git(baseRepo, 'worktree', 'add', '-b', `qaap/worktree/${slug}`, dir, 'HEAD');
        const tenDaysAgo = (Date.now() - 10 * DAY_MS) / 1000;
        fs.utimesSync(dir, tenDaysAgo, tenDaysAgo);
        return dir;
    };

    const buildGc = (gitPreferences: unknown): QaapWorktreeGcContribution => {
        const gc = Object.create(QaapWorktreeGcContribution.prototype) as QaapWorktreeGcContribution;
        Object.assign(gc, {
            worktreesRoots: () => [worktreesRoot],
            activeCwds: () => new Set<string>(),
            gitPreferences,
        });
        return gc;
    };

    /** A preferences store stub that answers only the retention entries the GC reads. */
    const retention = (entries: { login: string | undefined; days: number }[]): unknown => ({
        worktreeRetentionEntries: () => entries,
    });

    it('collects an aged worktree when no user chose a retention (the default)', async () => {
        const dir = addWorktree('alice', 'default1');
        await buildGc(undefined).sweep();
        expect(fs.existsSync(dir)).to.equal(false);
    });

    it('keeps an aged worktree whose owner chose never', async () => {
        const dir = addWorktree('alice', 'never1');
        await buildGc(retention([{ login: 'alice', days: 0 }])).sweep();
        expect(fs.existsSync(dir)).to.equal(true);
    });

    it('keeps the worktrees of the owner who chose 30 days, and still collects another owner\'s', async () => {
        const kept = addWorktree('alice', 'kept30');
        const collected = addWorktree('bob', 'gone01');
        await buildGc(retention([{ login: 'alice', days: 30 }])).sweep();
        expect(fs.existsSync(kept)).to.equal(true);
        expect(fs.existsSync(collected)).to.equal(false);
    });

    it('deletes nothing when the preferences cannot be read', async () => {
        const dir = addWorktree('alice', 'unread1');
        const unreadable = {
            worktreeRetentionEntries: (): never => {
                throw new Error('database locked');
            },
        };
        await buildGc(unreadable).sweep();
        expect(fs.existsSync(dir)).to.equal(true);
    });

    it('does not collect at all while the server GC is off, whatever a user chose', async () => {
        const saved = process.env.QAAP_WORKTREE_GC_DAYS;
        process.env.QAAP_WORKTREE_GC_DAYS = '0';
        try {
            const dir = addWorktree('alice', 'off001');
            await buildGc(retention([{ login: 'alice', days: 30 }])).sweep();
            expect(fs.existsSync(dir)).to.equal(true);
        } finally {
            if (saved === undefined) {
                delete process.env.QAAP_WORKTREE_GC_DAYS;
            } else {
                process.env.QAAP_WORKTREE_GC_DAYS = saved;
            }
        }
    });
});
