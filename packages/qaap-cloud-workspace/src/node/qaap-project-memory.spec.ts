// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    readProjectMemory, readProjectMemoryDocument, resolveMainCheckoutOfWorktree, saveWorktreeProjectMemory, writeProjectMemoryDocument,
} from './qaap-project-memory';

describe('qaap-project-memory', () => {

    let directory: string;
    let repo: string;
    let worktree: string;

    const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' });
    const file = (checkout: string): string => path.join(checkout, '.qaap', 'memory.md');
    const write = (checkout: string, text: string): void => {
        fs.mkdirSync(path.dirname(file(checkout)), { recursive: true });
        fs.writeFileSync(file(checkout), text);
    };
    const untracked = (): boolean => false;

    beforeEach(() => {
        directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-memory-')));
        repo = path.join(directory, 'repo');
        worktree = path.join(directory, 'task');
        fs.mkdirSync(repo);
        git('init', '-q');
        fs.writeFileSync(path.join(repo, 'a.txt'), 'a');
        git('add', '-A');
        git('commit', '-qm', 'init');
        git('worktree', 'add', '-q', '--detach', worktree);
    });

    afterEach(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));

    it('gives a task in a worktree the notes of its project', () => {
        write(repo, '# Notes\n- run npm run compile first\n');
        expect(readProjectMemory(worktree)).to.include('run npm run compile first');
        expect(readProjectMemory(repo)).to.equal(readProjectMemory(worktree));
        expect(readProjectMemory(directory)).to.equal(undefined);
    });

    it('keeps the new notes of a worktree for later tasks, once each, and leaves the worktree clean', () => {
        write(repo, '# Notes\n- old note');
        // The agent copied the note it was shown and added one of two lines.
        write(worktree, '# Notes\n* Old  note\n- 2026-12-23: no dark mode\n  asked for by the user\n');
        expect(saveWorktreeProjectMemory(worktree, untracked)).to.equal(1);
        expect(fs.readFileSync(file(repo), 'utf8')).to.equal('# Notes\n- old note\n- 2026-12-23: no dark mode\n  asked for by the user\n');
        expect(execFileSync('git', ['status', '--porcelain'], { cwd: worktree, encoding: 'utf8' })).to.equal('');
        expect(saveWorktreeProjectMemory(worktree, untracked)).to.equal(0);
        expect(readProjectMemory(worktree)).to.include('no dark mode');
    });

    it('creates the notes of a project that had none', () => {
        write(worktree, '- first');
        expect(saveWorktreeProjectMemory(worktree, untracked)).to.equal(1);
        expect(fs.readFileSync(file(repo), 'utf8')).to.equal('- first\n');
    });

    it('leaves notes that git tracks, and the project\'s own checkout, as they are', () => {
        write(worktree, '- first');
        expect(saveWorktreeProjectMemory(worktree, checkout => checkout === repo)).to.equal(0);
        expect([fs.existsSync(file(worktree)), fs.existsSync(file(repo))]).to.deep.equal([true, false]);
        write(repo, '- own');
        expect(saveWorktreeProjectMemory(repo, untracked)).to.equal(0);
        expect(fs.readFileSync(file(repo), 'utf8')).to.equal('- own');
    });

    it('drops the oldest notes over the limit, never the newest', () => {
        write(repo, Array.from({ length: 50 }, (_, index) => `- note number ${index}`).join('\n'));
        const text = readProjectMemory(repo, 200)!;
        expect(text.length).to.be.at.most(200);
        expect(text).to.match(/^\(Older notes omitted\.\)\n- note number \d+/).and.to.match(/- note number 49$/);
    });

    it('edits the notes of the project, also from a worktree, and refuses to drop a newer note', () => {
        const empty = readProjectMemoryDocument(worktree);
        expect(empty.text).to.equal('');
        const saved = writeProjectMemoryDocument(worktree, '- one\n', empty.revision)!;
        expect([saved.text, fs.readFileSync(file(repo), 'utf8'), fs.existsSync(file(worktree))]).to.deep.equal(['- one', '- one\n', false]);
        fs.appendFileSync(file(repo), '- added by an agent\n');
        expect(writeProjectMemoryDocument(repo, '- edited', saved.revision)).to.equal(undefined);
        expect(readProjectMemoryDocument(repo).text).to.include('added by an agent');
        writeProjectMemoryDocument(repo, ' ', readProjectMemoryDocument(repo).revision);
        expect(fs.existsSync(file(repo)), 'cleared').to.equal(false);
    });

    it('does not follow links or a forged worktree pointer', function (): void {
        if (process.platform === 'win32') {
            this.skip();
        }
        const secret = path.join(directory, 'secret');
        fs.writeFileSync(secret, '- token');
        fs.mkdirSync(path.join(worktree, '.qaap'));
        fs.symlinkSync(secret, file(worktree));
        expect(readProjectMemory(worktree)).to.equal(undefined);
        expect(saveWorktreeProjectMemory(worktree, untracked)).to.equal(0);
        // The project's `.qaap` pointing elsewhere is not written through.
        fs.unlinkSync(file(worktree));
        write(worktree, '- note');
        const elsewhere = path.join(directory, 'elsewhere');
        fs.mkdirSync(elsewhere);
        fs.symlinkSync(elsewhere, path.join(repo, '.qaap'));
        expect(saveWorktreeProjectMemory(worktree, untracked)).to.equal(0);
        expect(fs.readdirSync(elsewhere)).to.deep.equal([]);
        expect(() => writeProjectMemoryDocument(repo, '- x', readProjectMemoryDocument(repo).revision)).to.throw();
        expect(fs.readdirSync(elsewhere)).to.deep.equal([]);
        const forged = path.join(directory, 'forged');
        fs.mkdirSync(forged);
        fs.copyFileSync(path.join(worktree, '.git'), path.join(forged, '.git'));
        expect(resolveMainCheckoutOfWorktree(forged)).to.equal(undefined);
        expect(resolveMainCheckoutOfWorktree(worktree)).to.equal(repo);
    });
});
