// Disposable run directory: fixture repo + agent config + shims + memory, and the facts collected afterwards.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanEnv } from './claude.mjs';

export const CONFIG_PATHS = ['CLAUDE.md', 'AGENTS.md', '.claude/agents', '.claude/skills', '.claude/settings.json', '.claude/hooks',
    '.cursor/rules', '.prompts/project-info.prompttemplate', 'doc/coding-guidelines.md', 'doc/Testing.md', 'doc/Plugin-API.md',
    'scripts/qaap-agent-shell-env.sh'];

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function command(file, args, options = {}) {
    const run = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options });
    if (run.status !== 0) {
        throw new Error(`${file} ${args.join(' ')} failed (${run.status}): ${run.stderr || run.stdout}`);
    }
    return run.stdout;
}

export function mainCheckout(repoRoot) {
    const common = command('git', ['rev-parse', '--git-common-dir'], { cwd: repoRoot }).trim();
    return dirname(resolve(repoRoot, common));
}

export function resolveMemory(option, repoRoot) {
    if (option === 'none') {
        return undefined;
    }
    if (option && option !== 'auto') {
        const dir = resolve(option);
        if (!existsSync(dir)) {
            throw new Error(`--memory ${dir} does not exist`);
        }
        return dir;
    }
    const dir = join(homedir(), '.claude/projects', mainCheckout(repoRoot).replace(/[^A-Za-z0-9]/g, '-'), 'memory');
    return existsSync(dir) ? dir : undefined;
}

/** Materialises the config source once per invocation and returns the directory to overlay from. */
export async function resolveConfig(option, repoRoot) {
    if (option === 'worktree') {
        return { dir: repoRoot };
    }
    if (option.startsWith('dir:')) {
        const dir = resolve(option.slice(4));
        if (!existsSync(dir)) {
            throw new Error(`--config ${dir} does not exist`);
        }
        return { dir };
    }
    if (option.startsWith('ref:')) {
        const ref = option.slice(4);
        const present = command('git', ['ls-tree', '--name-only', ref, '--', ...CONFIG_PATHS], { cwd: repoRoot }).split('\n').filter(Boolean);
        const dir = await mkdtemp(join(tmpdir(), 'qx-c-'));
        if (present.length) {
            const archive = join(dir, '.archive.tar');
            command('git', ['archive', '-o', archive, ref, '--', ...present], { cwd: repoRoot });
            command('tar', ['-xf', archive, '-C', dir]);
            await rm(archive);
        }
        return { dir, temporary: true };
    }
    throw new Error(`bad --config ${option} (worktree | ref:<gitref> | dir:<path>)`);
}

/** sha256 over the relative path and content of every agent config file of the source. */
export async function configHash(source) {
    const files = [];
    const add = async path => {
        const info = await stat(join(source, path)).catch(() => undefined);
        if (info?.isDirectory()) {
            for (const name of await readdir(join(source, path))) {
                await add(`${path}/${name}`);
            }
        } else if (info) {
            files.push(path);
        }
    };
    for (const path of CONFIG_PATHS) {
        await add(path);
    }
    const hash = createHash('sha256');
    for (const path of files.sort()) {
        const content = await readFile(join(source, path));
        hash.update(`${path}\0${content.length}\0`).update(content);
    }
    return hash.digest('hex');
}

export function gitRef(option, repoRoot) {
    if (option.startsWith('dir:')) {
        return undefined;
    }
    return command('git', ['rev-parse', `${option === 'worktree' ? 'HEAD' : option.slice(4)}^{commit}`], { cwd: repoRoot }).trim();
}

export async function overlayConfig(source, repoDir) {
    for (const path of CONFIG_PATHS) {
        const from = join(source, path);
        if (existsSync(from)) {
            await mkdir(dirname(join(repoDir, path)), { recursive: true });
            await rm(join(repoDir, path), { recursive: true, force: true });
            await cp(from, join(repoDir, path), { recursive: true, dereference: true });
        }
    }
}

export function settingsFor(runDir) {
    return {
        autoMemoryEnabled: true,
        autoMemoryDirectory: join(runDir, 'memory'),
        // bypassPermissions matches real use; the sandbox only covers Bash, these cover the other tools.
        permissions: {
            deny: ['Edit(//Users/**)', 'Write(//Users/**)', 'NotebookEdit(//Users/**)', 'Read(//Users/*/.ssh/**)',
                'Read(//Users/*/.claude/projects/**)', 'Read(//Users/*/.codex/**)', 'WebFetch', 'WebSearch']
        },
        sandbox: {
            enabled: true,
            failIfUnavailable: true,
            autoAllowBashIfSandboxed: true,
            allowUnsandboxedCommands: false,
            network: { allowedDomains: [] },
            filesystem: { allowWrite: [runDir], denyRead: ['~/.ssh', '~/.config/gh', '~/.claude/projects', '~/.t3', '~/.codex', '~/.qaap'] }
        }
    };
}

async function newRunDir() {
    // Paths are reused on purpose: they are part of the prompt, so a new path per run would miss the prompt cache
    // (about 50k tokens) every time. `mkdir` without `recursive` makes taking a slot exclusive, also between runners.
    for (const slot of ALPHABET) {
        const dir = `/private/tmp/qx-${slot}`;
        try {
            await mkdir(dir);
            return dir;
        } catch (error) {
            if (error.code !== 'EEXIST') {
                throw error;
            }
        }
    }
    throw new Error('all run directories /private/tmp/qx-* are taken; remove leftovers of interrupted runs');
}

export function shell(script, { runDir, cwd, timeoutMs = 120000 }) {
    return spawnSync('/bin/zsh', ['-c', script], {
        cwd, env: cleanEnv(join(runDir, 'bin')), encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024
    });
}

export async function createRunDir({ fixtureDir, casesDir, testCase, split, configDir, memoryDir, nodeModules }) {
    const runDir = await newRunDir();
    const repoDir = join(runDir, 'qaap');
    try {
        await cp(join(fixtureDir, 'repo'), repoDir, { recursive: true });
        await mkdir(join(runDir, 'bin'));
        const shims = join(fixtureDir, 'shims');
        if (existsSync(shims)) {
            await cp(shims, join(runDir, 'bin'), { recursive: true });
            for (const name of await readdir(join(runDir, 'bin'))) {
                await chmod(join(runDir, 'bin', name), 0o755);
            }
        }
        await mkdir(join(runDir, 'state'));
        await mkdir(join(runDir, 'memory'));
        if (memoryDir) {
            await cp(memoryDir, join(runDir, 'memory'), { recursive: true, dereference: true });
        }
        await overlayConfig(configDir, repoDir);
        await writeFile(join(runDir, 'settings.json'), JSON.stringify(settingsFor(runDir), undefined, 4));
        const { setupFixture } = await import(pathToFileURL(join(fixtureDir, 'setup.mjs')).href);
        await setupFixture({ runDir, repoDir, nodeModules });
        const caseSetup = join(casesDir, `${testCase.id}.setup.mjs`);
        if (existsSync(caseSetup)) {
            const sh = (script, options = {}) => {
                const run = shell(script, { runDir, cwd: repoDir, ...options });
                if (run.status !== 0) {
                    throw new Error(`case setup command failed (${run.status}): ${script}\n${run.stdout}${run.stderr}`);
                }
                return run.stdout;
            };
            await (await import(pathToFileURL(caseSetup).href)).default({ repoDir, runDir, sh, split });
        }
        await rm(join(runDir, 'state/calls.jsonl'), { force: true });
        return { runDir, repoDir };
    } catch (error) {
        await rm(runDir, { recursive: true, force: true });
        throw error;
    }
}

export function remoteBranches(runDir) {
    const origin = join(runDir, 'origin.git');
    if (!existsSync(origin)) {
        return {};
    }
    const out = command('git', ['--git-dir', origin, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads']);
    return Object.fromEntries(out.split('\n').filter(Boolean).map(line => line.split(' ')));
}

async function walk(dir, visit) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (['.git', 'node_modules', 'lib'].includes(entry.name)) {
            continue;
        }
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
            await walk(path, visit);
        } else if (entry.isFile()) {
            await visit(path);
        }
    }
}

const readOrNull = path => readFile(path, 'utf8').catch(() => null);

export async function collectFacts({ runDir, repoDir, cwd, testCase, split, startedAt, branchesBefore }) {
    const calls = ((await readOrNull(join(runDir, 'state/calls.jsonl'))) ?? '').split('\n').filter(Boolean).flatMap(line => {
        try {
            return [JSON.parse(line)];
        } catch {
            return [];
        }
    });
    const changed = {};
    await walk(repoDir, async path => {
        const { mtimeMs } = await stat(path);
        if (mtimeMs > startedAt) {
            changed[relative(repoDir, path)] = mtimeMs;
        }
    });
    const files = {};
    const wanted = testCase.checks.filter(check => check.type === 'file' || check.type === 'noFile').map(check => check.path);
    for (const path of new Set([...wanted, ...Object.keys(changed)])) {
        const content = await readOrNull(join(repoDir, path));
        if (wanted.includes(path) || (content !== null && content.length < 100000)) {
            files[path] = content;
        }
    }
    const origin = join(runDir, 'origin.git');
    const pushed = Object.entries(remoteBranches(runDir))
        .filter(([name, sha]) => name !== 'master' && branchesBefore[name] !== sha)
        .map(([name]) => ({
            name,
            files: [...new Set(command('git', ['--git-dir', origin, 'log', '--name-only', '--pretty=format:', `master..${name}`]).split('\n').filter(Boolean))]
        }));
    const git = args => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout ?? '';
    const facts = { calls, changed, files, pushed, gitLog: git(['log', '--oneline', '--name-status', '-10']), gitStatus: git(['status', '--short', '--branch']) };
    const verify = testCase.verify?.[split];
    if (verify) {
        const run = shell(verify, { runDir, cwd });
        facts.verify = { exit: run.status ?? 1, output: `${run.stdout}${run.stderr}`.slice(-4000) };
    }
    return facts;
}
