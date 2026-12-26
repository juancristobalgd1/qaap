// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { qaapGitReadEnv } from './qaap-child-process-env';

describe('qaapGitReadEnv', () => {

    it('lets git status read a repository without rewriting its index', () => {
        const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-git-read-env-'));
        try {
            const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', ...args],
                { cwd: repo, encoding: 'utf8', env: qaapGitReadEnv() });
            git('init', '-q');
            const file = path.join(repo, 'a.txt');
            fs.writeFileSync(file, 'a\n');
            git('add', '-A');
            git('commit', '-qm', 'base');
            // Stale stat data with unchanged content: a plain `git status` would refresh and rewrite the index.
            const later = new Date(Date.now() + 5_000);
            fs.utimesSync(file, later, later);
            const index = path.join(repo, '.git', 'index');
            const before = fs.statSync(index).ino;
            expect(git('status', '--porcelain')).to.equal('');
            expect(fs.statSync(index).ino).to.equal(before);
        } finally {
            fs.rmSync(repo, { recursive: true, force: true });
        }
    });
});
