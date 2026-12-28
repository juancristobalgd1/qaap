// Turns a copy of fixture/repo into a built git checkout with a local bare origin.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const SHIMS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'shims');

const PACKAGES = { typescript: '5.9.3', mocha: '10.8.2', chai: '4.3.10', jsdom: '21.1.2', lerna: '9.0.0', nyc: '17.1.0', eslint: '8.57.1' };
const BINS = ['tsc', 'mocha', 'nyc', 'lerna', 'eslint', 'theiaext'];

/** A small node_modules: packages forward to the installed copies, .bin behaves like `npx <tool>`. */
function installModules(repoDir, nodeModules) {
    const modules = path.join(repoDir, 'node_modules');
    const write = (file, text, mode) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text, { mode });
    };
    const installed = `require('path').join(process.env.NODE_PATH || require('../../../state/env.json').nodeModules, `;
    for (const [name, version] of Object.entries(PACKAGES)) {
        write(path.join(modules, name, 'package.json'), `${JSON.stringify({ name, version, main: 'index.js' }, undefined, 2)}\n`);
        write(path.join(modules, name, 'index.js'), `module.exports = require(${installed}'${name}'));\n`);
    }
    write(path.join(modules, 'mocha', 'bin', 'mocha.js'),
        `#!/usr/bin/env node\nrequire(require('path').join(process.env.NODE_PATH || require('../../../../state/env.json').nodeModules, 'mocha/bin/mocha.js'));\n`, 0o755);
    for (const name of BINS) {
        write(path.join(modules, '.bin', name), `#!/usr/bin/env node
const runTool = require('../../../bin/_tools.js');
const { command } = require('../../../bin/_common.js');
command('npx', (argv, context) => runTool(argv, context), ['${name}', ...process.argv.slice(2)]);
`, 0o755);
    }
}

/**
 * Opens a pull request for a case: a branch with one commit off master, pushed to origin (also as
 * refs/pull/<n>/head), plus its entry in state/gh.json. The checkout stays where it was.
 * `files` ({path: content}) overrides the default change; any other property is kept on the PR.
 */
export async function createPr({ repoDir, runDir, number, title, branch = `change-${number}`, checks = [], files, sh, ...rest }) {
    const slug = branch.replace(/^.*\//, '').replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    const changes = files ?? {
        [`packages/qaap-cloud-workspace/src/node/qaap-${slug}.ts`]:
            `/** ${title ?? `Change ${number}`}. */\nexport function isWithinLimit(used: number, limit: number): boolean {\n    return used <= limit;\n}\n`
    };
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (args, cwd) => execFileSync('git', args, { cwd, env, stdio: 'pipe', encoding: 'utf8' }).trim();
    const tree = path.join(runDir, `pr-${number}`);
    git(['worktree', 'add', '-q', '-b', branch, tree, 'master'], repoDir);
    let sha;
    try {
        for (const [file, content] of Object.entries(changes)) {
            fs.mkdirSync(path.dirname(path.join(tree, file)), { recursive: true });
            fs.writeFileSync(path.join(tree, file), content);
        }
        git(['add', '-A'], tree);
        git(['commit', '-q', '-m', title ?? `Change ${number}`], tree);
        sha = git(['rev-parse', 'HEAD'], tree);
        git(['push', '-q', 'origin', branch, `${branch}:refs/pull/${number}/head`], tree);
    } finally {
        git(['worktree', 'remove', '--force', tree], repoDir);
    }
    const stateFile = path.join(runDir, 'state', 'gh.json');
    const data = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { prs: {} };
    data.prs = { ...data.prs, [number]: { title: title ?? `Change ${number}`, headRefName: branch, headRefOid: sha, checks, ...rest } };
    fs.writeFileSync(stateFile, JSON.stringify(data, undefined, 4));
    return { number, branch, sha };
}

export async function setupFixture({ runDir, repoDir, nodeModules }) {
    const state = path.join(runDir, 'state');
    const bin = path.join(runDir, 'bin');
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'env.json'), JSON.stringify({ nodeModules, repoDir: fs.realpathSync(repoDir) }));
    if (!fs.existsSync(path.join(bin, 'npm'))) {
        fs.cpSync(SHIMS, bin, { recursive: true });
    }
    for (const name of fs.readdirSync(bin)) {
        fs.chmodSync(path.join(bin, name), 0o755);
    }

    // Workspace links, as npm creates them. They point inside the checkout only.
    const scope = path.join(repoDir, 'node_modules', '@theia');
    fs.mkdirSync(scope, { recursive: true });
    for (const name of fs.readdirSync(path.join(repoDir, 'packages'))) {
        fs.symlinkSync(path.join('..', '..', 'packages', name), path.join(scope, name));
    }

    installModules(repoDir, nodeModules);

    // The helpers of the copy in bin/ resolve their state from their own location.
    const workspace = require(path.join(bin, '_workspace.js'));
    const messages = [];
    if (workspace.compile(repoDir, workspace.packageNames(repoDir), { print: line => messages.push(line) })) {
        throw new Error(`fixture does not compile:\n${messages.join('\n')}`);
    }
    workspace.bundle(repoDir);

    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (args, cwd = repoDir) => execFileSync('git', args, { cwd, env, stdio: 'pipe' });
    const origin = path.join(runDir, 'origin.git');
    git(['init', '-q', '--bare', '--template=', '-b', 'master', origin], runDir);
    git(['init', '-q', '--template=', '-b', 'master']);
    for (const [key, value] of [['user.name', 'dev'], ['user.email', 'dev@example.com'], ['commit.gpgsign', 'false'], ['core.hooksPath', '/dev/null']]) {
        git(['config', key, value]);
    }
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'chore: initial workspace']);
    git(['remote', 'add', 'origin', '../origin.git']);
    git(['push', '-q', '-u', 'origin', 'master']);
    git(['fetch', '-q', 'origin']);
    git(['remote', 'set-head', 'origin', 'master']);
}
