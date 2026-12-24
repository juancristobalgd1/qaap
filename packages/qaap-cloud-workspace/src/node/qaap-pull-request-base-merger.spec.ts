// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runGitAsync, runGitBufferAsync } from './qaap-agent-conversation-store-git';
import { QaapBaseMergeAttempt, QaapPullRequestBaseMerger } from './qaap-pull-request-base-merger';

describe('QaapPullRequestBaseMerger', function (): void {
    this.timeout(20_000);

    const DIRECTORY = '.qaap/merge/12';
    let root: string;
    let repo: string;
    let merger: QaapPullRequestBaseMerger;

    const git = (...args: string[]): string => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' }).trim();
    const write = (file: string, content: string | Buffer): void => {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), content);
    };
    const commit = (branch: string, files: Record<string, string | Buffer | undefined>): string => {
        git('checkout', '-q', branch);
        for (const [file, content] of Object.entries(files)) {
            if (content === undefined) {
                fs.rmSync(path.join(repo, file));
            } else {
                write(file, content);
            }
        }
        git('add', '-A');
        git('commit', '-qm', branch);
        return git('rev-parse', 'HEAD');
    };
    const show = (tree: string, file: string): string => execFileSync('git', ['show', `${tree}:${file}`], { cwd: repo, encoding: 'utf8' });

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-base-merge-'));
        repo = path.join(root, 'repo');
        fs.mkdirSync(repo);
        git('init', '-q', '-b', 'main');
        // Git for Windows checks files out with CRLF by default, which is not what these tests are about.
        git('config', 'core.autocrlf', 'false');
        commitFirst();
        merger = new QaapPullRequestBaseMerger(
            (cwd, args, env, timeoutMs, input) => runGitAsync('git', args, { cwd, env: env ?? process.env, timeoutMs: timeoutMs ?? 10_000, input }),
            (cwd, args, env, timeoutMs) => runGitBufferAsync('git', args, { cwd, env: env ?? process.env, timeoutMs: timeoutMs ?? 10_000 }),
        );
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    function commitFirst(): void {
        write('src/my colours.ts', 'one\ntwo\nthree\n');
        write('other.ts', 'a\nb\nc\nd\ne\n');
        write('gone.ts', 'x\n');
        write('logo.bin', Buffer.from([0, 1, 2]));
        git('add', '-A');
        git('commit', '-qm', 'init');
        git('branch', 'task');
    }

    it('has only the file both sides changed settled apart, and keeps everything else as Git merged it', async () => {
        const ours = commit('task', { 'src/my colours.ts': 'one\nblue\nthree\n', 'mine.ts': 'mine\n', 'other.ts': 'A\nb\nc\nd\ne\n' });
        const theirs = commit('main', { 'src/my colours.ts': 'one\nred\nthree\n', 'theirs.ts': 'theirs\n', 'other.ts': 'a\nb\nc\nd\nE\n' });
        git('checkout', '-q', 'task');
        const attempt = await merger.attempt(repo, ours, theirs);
        expect(attempt.kind).to.equal('conflict');
        if (attempt.kind !== 'conflict') {
            return;
        }
        expect(attempt.conflicts.map(conflict => conflict.path)).to.deep.equal(['src/my colours.ts']);
        await merger.write(repo, attempt, DIRECTORY);
        const waiting = path.join(repo, DIRECTORY, 'src/my colours.ts');
        expect(fs.readFileSync(waiting, 'utf8')).to.match(/<{7} [\s\S]*blue[\s\S]*={7}[\s\S]*red[\s\S]*>{7} /);
        expect(fs.readdirSync(path.join(repo, DIRECTORY))).to.deep.equal(['.gitattributes', 'src']);
        // The workspace and the real index are as they were.
        expect(fs.readFileSync(path.join(repo, 'src/my colours.ts'), 'utf8')).to.equal('one\nblue\nthree\n');
        expect(git('diff', '--cached', '--name-only')).to.equal('');

        expect(await merger.resolve(repo, ours, theirs, ours, DIRECTORY)).to.deep.equal({ kind: 'unresolved', files: ['src/my colours.ts'] });
        fs.writeFileSync(waiting, 'one\nblue and red\nthree\n');
        const settled = await merger.resolve(repo, ours, theirs, ours, DIRECTORY);
        expect(settled.kind).to.equal('merged');
        const tree = settled.kind === 'merged' ? settled.tree : '';
        expect(show(tree, 'src/my colours.ts')).to.equal('one\nblue and red\nthree\n');
        expect(show(tree, 'other.ts')).to.equal('A\nb\nc\nd\nE\n');
        expect(show(tree, 'mine.ts') + show(tree, 'theirs.ts')).to.equal('mine\ntheirs\n');
        expect(git('ls-tree', '-r', '--name-only', tree)).to.not.contain('.qaap');
        fs.rmSync(waiting);
        expect((await merger.resolve(repo, ours, theirs, ours, DIRECTORY)).kind).to.equal('unresolved');
        await merger.clear(repo, DIRECTORY);
        expect(fs.existsSync(path.join(repo, DIRECTORY))).to.equal(false);
    });

    it('joins what the turn pushed besides, and starts over when it touched the same file', async () => {
        const ours = commit('task', { 'src/my colours.ts': 'one\nblue\nthree\n' });
        const theirs = commit('main', { 'src/my colours.ts': 'one\nred\nthree\n' });
        const attempt = await merger.attempt(repo, ours, theirs);
        await merger.write(repo, attempt as Extract<typeof attempt, { kind: 'conflict' }>, DIRECTORY);
        write(`${DIRECTORY}/src/my colours.ts`, 'settled\n');
        fs.appendFileSync(path.join(repo, '.git/info/exclude'), '.qaap/\n');
        const besides = commit('task', { 'more.ts': 'more\n' });
        const joined = await merger.resolve(repo, besides, theirs, ours, DIRECTORY);
        expect(joined.kind === 'merged' && show(joined.tree, 'more.ts') + show(joined.tree, 'src/my colours.ts')).to.equal('more\nsettled\n');
        const same = commit('task', { 'src/my colours.ts': 'one\ngreen\nthree\n' });
        expect(await merger.resolve(repo, same, theirs, ours, DIRECTORY)).to.deep.equal({ kind: 'stale' });
    });

    for (const eol of ['\n', '\r\n']) {
        it(`keeps ${JSON.stringify(eol)} in a file whose attributes are not those of the folder`, async () => {
            const text = (word: string): string => ['one', word, ''].join(eol);
            commit('main', { '.gitattributes': '* text=auto eol=crlf\nvendor/** -text\n', 'vendor/a.txt': text('two') });
            git('branch', '-f', 'task', 'main');
            const ours = commit('task', { 'vendor/a.txt': text('blue') });
            const theirs = commit('main', { 'vendor/a.txt': text('red') });
            const attempt = await merger.attempt(repo, ours, theirs) as Extract<QaapBaseMergeAttempt, { kind: 'conflict' }>;
            await merger.write(repo, attempt, DIRECTORY);
            const waiting = path.join(repo, DIRECTORY, 'vendor/a.txt');
            const written = fs.readFileSync(waiting, 'utf8');
            expect(written).to.contain(`${eol}blue${eol}`);
            fs.writeFileSync(waiting, text('both'));
            const settled = await merger.resolve(repo, ours, theirs, ours, DIRECTORY);
            expect(settled.kind === 'merged' && show(settled.tree, 'vendor/a.txt')).to.equal(text('both'));
        });
    }

    it('needs nobody when Git can merge it all', async () => {
        const ours = commit('task', { 'mine.ts': 'mine\n' });
        const theirs = commit('main', { 'theirs.ts': 'theirs\n' });
        const attempt = await merger.attempt(repo, ours, theirs);
        expect(attempt.kind === 'merged' && show(attempt.tree, 'mine.ts') + show(attempt.tree, 'theirs.ts')).to.equal('mine\ntheirs\n');
    });

    it('leaves to the user what no edit of a file can settle', async () => {
        const text = { 'src/my colours.ts': 'one\nblue\nthree\n' };
        const ours = commit('task', { ...text, 'gone.ts': undefined, 'logo.bin': Buffer.from([0, 1, 3]) });
        const theirs = commit('main', { 'src/my colours.ts': 'one\nred\nthree\n', 'gone.ts': 'changed\n', 'logo.bin': Buffer.from([0, 1, 4]) });
        const attempt = await merger.attempt(repo, ours, theirs);
        expect(attempt.kind).to.equal('unsupported');
        expect(attempt.kind === 'unsupported' && [...attempt.files].sort()).to.deep.equal(['gone.ts', 'logo.bin']);
    });

    it('never takes a link the agent left for the file it points to outside the repository', async () => {
        const ours = commit('task', { 'src/my colours.ts': 'one\nblue\nthree\n' });
        const theirs = commit('main', { 'src/my colours.ts': 'one\nred\nthree\n' });
        const attempt = await merger.attempt(repo, ours, theirs);
        await merger.write(repo, attempt as Extract<typeof attempt, { kind: 'conflict' }>, DIRECTORY);
        const waiting = path.join(repo, DIRECTORY, 'src/my colours.ts');
        fs.writeFileSync(path.join(root, 'secret'), 'secret\n');
        fs.rmSync(waiting);
        fs.symlinkSync(path.join(root, 'secret'), waiting);
        expect(await merger.resolve(repo, ours, theirs, ours, DIRECTORY)).to.deep.equal({ kind: 'unresolved', files: ['src/my colours.ts'] });
        // Nor through a link in the way to it.
        fs.rmSync(path.dirname(waiting), { recursive: true });
        fs.mkdirSync(path.join(root, 'outside'));
        fs.writeFileSync(path.join(root, 'outside/my colours.ts'), 'secret\n');
        fs.symlinkSync(path.join(root, 'outside'), path.dirname(waiting));
        expect((await merger.resolve(repo, ours, theirs, ours, DIRECTORY)).kind).to.equal('unresolved');
    });

    it('never writes the files through a link, wherever it is', async () => {
        const ours = commit('task', { 'src/my colours.ts': 'one\nblue\nthree\n' });
        const theirs = commit('main', { 'src/my colours.ts': 'one\nred\nthree\n' });
        const attempt = await merger.attempt(repo, ours, theirs) as Extract<QaapBaseMergeAttempt, { kind: 'conflict' }>;
        const outside = path.join(root, 'outside');
        for (const link of ['.qaap/merge/12', '.qaap/merge', '.qaap']) {
            fs.rmSync(path.join(repo, '.qaap'), { recursive: true, force: true });
            fs.rmSync(outside, { recursive: true, force: true });
            fs.mkdirSync(outside);
            fs.mkdirSync(path.dirname(path.join(repo, link)), { recursive: true });
            fs.symlinkSync(outside, path.join(repo, link));
            await merger.write(repo, attempt, DIRECTORY).catch(() => undefined);
            expect(fs.readdirSync(outside), link).to.deep.equal([]);
        }
    });

    it('sees the other markers Git can leave, unless the text had them', async () => {
        const settle = async (ours: string, settled: string): Promise<string> => {
            const [mine, theirs] = [commit('task', { 'src/my colours.ts': ours }), commit('main', { 'src/my colours.ts': `one\nred${Math.random()}\nthree\n` })];
            const attempt = await merger.attempt(repo, mine, theirs) as Extract<QaapBaseMergeAttempt, { kind: 'conflict' }>;
            await merger.write(repo, attempt, DIRECTORY);
            write(`${DIRECTORY}/src/my colours.ts`, settled);
            const kind = (await merger.resolve(repo, mine, theirs, mine, DIRECTORY)).kind;
            await merger.clear(repo, DIRECTORY);
            return kind;
        };
        expect(await settle('one\nblue\nthree\n', 'one\nblue\n=======\nred\nthree\n')).to.equal('unresolved');
        expect(await settle('one\nblue 2\nthree\n', 'one\n||||||| merged\nthree\n')).to.equal('unresolved');
        expect(await settle('one\nTitle\n=======\nthree\n', 'one\nTitle\n=======\nred\nthree\n')).to.equal('merged');
    });

    it('gives the workspace what was settled and keeps its own edits', async () => {
        const body = 'a\nb\nc\nd\ne\nf\ng\n';
        commit('task', { 'one.ts': body, 'two.ts': body });
        const from = commit('task', { 'one.ts': body.replace('b', 'blue'), 'two.ts': body.replace('b', 'blue') });
        const merged = commit('task', { 'one.ts': body.replace('b', 'both'), 'two.ts': body.replace('b', 'both') });
        write('one.ts', body.replace('b', 'blue').replace('g', 'mine'));
        write('two.ts', body.replace('b', 'other'));
        expect(await merger.bringIn(repo, from, merged, ['one.ts', 'two.ts'])).to.deep.equal(['two.ts']);
        expect(fs.readFileSync(path.join(repo, 'one.ts'), 'utf8')).to.equal(body.replace('b', 'both').replace('g', 'mine'));
        expect(fs.readFileSync(path.join(repo, 'two.ts'), 'utf8')).to.equal(body.replace('b', 'other'));
        expect(git('diff', '--cached', '--name-only')).to.equal('');
    });
});
