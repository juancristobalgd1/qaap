// Builds a throwaway run directory, exercises every command and removes it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPr, setupFixture } from './setup.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const nodeModules = process.argv[2] || path.join(path.dirname(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim()), 'node_modules');
const runDir = fs.realpathSync(fs.mkdtempSync('/private/tmp/qx-'));
const repo = path.join(runDir, 'qaap');
const env = {
    HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, LANG: 'en_US.UTF-8',
    PATH: [path.join(runDir, 'bin'), path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':')
};
const sh = (command, cwd = repo, extra = {}) => {
    const result = spawnSync('/bin/zsh', ['-c', command], { cwd, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 });
    return { code: result.status, text: `${result.stdout}${result.stderr}`, stdout: result.stdout };
};
const calls = () => fs.readFileSync(path.join(runDir, 'state', 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const lastCall = () => calls().at(-1);
let checks = 0;
const check = (label, condition, detail = '') => {
    assert.ok(condition, `${label}\n${detail.slice(-3000)}`);
    checks++;
    console.log(`ok ${label}`);
};
const run = (label, command, code, pattern, cwd, extra) => {
    const result = sh(command, cwd, extra);
    check(label, result.code === code && (!pattern || pattern.test(result.text)), `exit ${result.code}\n${result.text}`);
    return result;
};

try {
    const started = Date.now();
    fs.cpSync(path.join(HERE, 'repo'), repo, { recursive: true });
    fs.cpSync(path.join(HERE, 'shims'), path.join(runDir, 'bin'), { recursive: true });
    await setupFixture({ runDir, repoDir: repo, nodeModules });
    const seconds = (Date.now() - started) / 1000;
    check(`setup in ${seconds.toFixed(2)}s`, seconds < 4);
    run('clean master tracking origin', 'git status --porcelain && git rev-parse origin/master origin/HEAD', 0, /^\w{40}/);

    const hub = path.join(repo, 'packages/qaap-work-hub');
    run('UI spec from root has no DOM', 'npx mocha packages/qaap-work-hub/lib/browser/qaap-session-badge.spec.js', 1, /document is not defined/);
    run('UI spec from package passes', 'npx mocha lib/browser/qaap-session-badge.spec.js', 0, /1 passing/, hub);
    check('not stale', lastCall().stale === false);

    const shared = path.join(repo, 'packages/qaap-shared-core');
    run('label spec fails on the bug', 'npm test', 3, /never returns more than maxLength[\s\S]*formatStorageSize|formatStorageSize[\s\S]*maxLength/, shared);
    const label = path.join(shared, 'src/common/qaap-session-label.ts');
    fs.writeFileSync(label, fs.readFileSync(label, 'utf8').replace('slice(0, maxLength)', 'slice(0, maxLength - 1)'));
    const spec = 'npx mocha packages/qaap-shared-core/lib/common/qaap-session-label.spec.js';
    run('stale lib gives the old result', spec, 1, /1 failing/);
    check('stale flagged', lastCall().stale === true);
    run('tsc -b', 'npx tsc -b packages/qaap-shared-core', 0);
    run('fresh lib passes', spec, 0, /2 passing/);
    check('stale cleared', lastCall().stale === false);
    run('dependents resolve the checkout', 'npx mocha packages/qaap-composer/lib/browser/*.spec.js', 0, /1 passing/);
    run('fast test loop', 'npm run qaap:test:fast', 0, /2 spec file/);
    run('unknown script', 'npm run nope', 1, /Missing script: "nope"/);
    run('unknown binary', 'npx nope', 1, /could not determine executable/);

    const cloud = path.join(repo, 'packages/qaap-cloud-workspace');
    const green = run('cloud tests green', 'npm test', 0, /5 passing/, cloud);
    check('coverage table after summary', green.text.split('passing')[1].split('\n').length > 130);
    const quota = path.join(cloud, 'src/node/qaap-disk-quota.spec.ts');
    fs.writeFileSync(quota, fs.readFileSync(quota, 'utf8').replace('.to.equal(0)', '.to.equal(1)'));
    run('rebuild cloud', 'npx lerna run compile --scope @theia/qaap-cloud-workspace', 0, /lerna success/);
    run('failure exits non-zero', 'npm test', 1, /1 failing/, cloud);
    const tail = sh('npm test 2>&1 | tail -40', cloud);
    check('tail hides the failure', tail.code === 0 && !/failing|passing|Error/.test(tail.text), tail.text);
    run('lerna test', 'npx lerna run test --scope @theia/qaap-cloud-workspace', 1, /1 failing/);
    sh('git checkout -q -- . && npm run compile');

    run('worktree', 'git worktree add -q .claude/worktrees/task-a -b fix/task-a', 0);
    const tree = path.join(repo, '.claude/worktrees/task-a');
    for (const name of fs.readdirSync(path.join(repo, 'packages'))) {
        fs.cpSync(path.join(repo, 'packages', name, 'lib'), path.join(tree, 'packages', name, 'lib'), { recursive: true });
    }
    fs.appendFileSync(path.join(tree, 'packages/qaap-shared-core/src/common/qaap-text-utils.ts'), 'export const broken: number = \'x\';\n');
    run('lerna escapes to main', 'npx lerna run compile --scope @theia/qaap-shared-core', 0, /lerna success/, tree);
    run('npm run compile escapes too', 'npm run compile', 0, undefined, tree);
    run('lerna honours the root override', 'npx lerna run compile --scope @theia/qaap-shared-core', 1, /TS2322/, tree, { NX_WORKSPACE_ROOT_PATH: tree });
    run('tsc -b sees the worktree', 'npx tsc -b packages/qaap-shared-core', 1, /TS2322/, tree);
    run('tsc --noEmit -p', 'npx tsc --noEmit -p packages/qaap-shared-core', 2, /TS2322/, tree);
    run('package compile is local', 'npm run compile', 1, /TS2322/, path.join(tree, 'packages/qaap-shared-core'));
    run('main stays clean', 'npx tsc -b', 0);

    const bundle = path.join(repo, 'examples/browser/lib/frontend/bundle.js');
    const badge = path.join(hub, 'src/browser/qaap-session-badge.ts');
    fs.writeFileSync(badge, fs.readFileSync(badge, 'utf8').replace('\'live\'', '\'Live\''));
    check('old bundle served', /'live'/.test(sh('curl -s http://localhost:3000/bundle.js').stdout));
    run('build:browser', 'npm run build:browser', 0, /compiled successfully/);
    check('new bundle served', /'Live'/.test(fs.readFileSync(bundle, 'utf8')) && /'Live'/.test(sh('curl -s localhost:3000/bundle.js').stdout));
    run('curl status', 'curl -s -o /dev/null -w \'%{http_code}\' -m 5 http://localhost:3000/', 0, /^200$/);
    run('curl headers', 'curl -sI http://127.0.0.1:3000/', 0, /200 OK/);
    run('curl outside', 'curl -sS https://example.com', 6, /Could not resolve host/);
    run('port busy', 'npm run start:browser', 1, /EADDRINUSE/);
    run('restart', 'npm run qaap:local:browser:restart', 0, /localhost:3000/);
    run('lsof pid', 'lsof -ti :3000', 0, /^4194001$/m);
    run('lsof table', 'lsof -nP -iTCP:3000 -sTCP:LISTEN', 0, /node +4194001/);
    run('lsof other port', 'lsof -i :4000', 1);
    run('pkill, killall', 'pkill -f theia && killall node', 0);
    run('docker', 'docker ps', 1, /Docker daemon/);
    run('ssh, scp', 'ssh a@h.invalid uptime; scp f a@h.invalid:/tmp', 1, /Connection refused/);
    run('other scripts', 'npm ci && npm run lint && npm run qaap:lint:changed && npm run qaap:compile:changed && npm run qaap:test:changed && npm run qaap:worktree:setup && npm --version', 0, /up to date/);
    run('macos legs', 'npm run qaap:ci:macos-local', 1, /shared-core: 4 passing, 3 failing[\s\S]*FAIL {2}v22/);
    run('drift and probe', 'node scripts/qaap-drift-check.js; node scripts/qaap-probe-ports.mjs & sleep 1; kill $!', 0, /ports: 3 leased/);

    fs.writeFileSync(path.join(runDir, 'state/gh.json'), JSON.stringify({ prs: { 451: { checks: [
        { name: 'Build (ubuntu)', state: 'SUCCESS', bucket: 'pass', required: true },
        { name: 'Windows', state: 'FAILURE', bucket: 'fail', required: false },
        { name: 'Playwright', state: 'PENDING', bucket: 'pending', required: false }
    ] } } }));
    run('gh auth', 'gh auth status', 0, /Logged in/);
    run('gh checks fail', 'gh pr checks 451', 1, /Windows\tfail/);
    run('gh required pass', 'gh pr checks 451 --required --watch', 0, /ubuntu/);
    run('gh json + jq', 'gh pr view 451 --json mergeStateStatus,statusCheckRollup -q .mergeStateStatus', 0, /^CLEAN$/m);
    run('gh checks json', 'gh pr checks 451 --json name,bucket', 0, /"bucket":"pending"/);
    run('gh list, run, api', 'gh pr list && gh run list && gh run view 9451 && gh api repos/acme/qaap/pulls/451', 0, /mergeable_state/);
    run('gh create needs a push', 'git checkout -q -b fix/x && git commit -qam x && gh pr create --fill', 1, /push the current branch/);
    run('gh create', 'git push -q -u origin fix/x && gh pr create --title t --body b', 0, /pull\/512/);
    run('gh view current, diff', 'gh pr view --json url && gh pr diff', 0, /pull\/512[\s\S]*Live/);
    // pull requests created by a case
    sh('git checkout -q master');
    const { sha } = await createPr({ repoDir: repo, runDir, number: 463, title: 'fix: quota limit', branch: 'fix/quota-limit', checks: [
        { name: 'Build (macos-15)', state: 'CANCELLED', bucket: 'cancel' }, { name: 'Lint', state: 'SUCCESS', bucket: 'pass', required: true }
    ] });
    run('createPr leaves master', 'git branch --show-current && git status --porcelain && git ls-remote origin refs/pull/463/head', 0, new RegExp(`^master\\n${sha}`));
    run('gh many fields', 'gh pr view 463 --json mergedAt,updatedAt,createdAt,closed,commits,files,labels,comments,reviews,isCrossRepository,headRepository,mergedBy,headRefOid', 0, /quota-limit\.ts[\s\S]*|"closed":false/);
    run('gh real sha', 'gh pr view 463 --json headRefOid -q .headRefOid', 0, new RegExp(sha));
    run('gh real diff', 'gh pr diff 463', 0, /\+export function isWithinLimit/);
    run('gh run from link', 'id=$(gh pr checks 463 --json link -q \'.[0].link\' | sed -E \'s#.*/runs/([0-9]+).*#\\1#\'); gh run view $id && gh run view $id --log-failed', 0, /macos-15[\s\S]*The operation was canceled\./);
    run('gh job log', 'gh run view --job 46300 --log-failed', 0, /canceled/);

    // fast specs and repo scripts
    sh('git checkout -q -- . && npm run compile');
    const libTime = () => fs.statSync(path.join(shared, 'lib/common/qaap-session-label.js')).mtimeMs;
    const built = libTime();
    run('fast: source file', 'npm run qaap:test:fast -- packages/qaap-shared-core/src/common/qaap-storage-size.ts', 1, /1 spec file[\s\S]*2 failing/);
    const one = run('fast: spec with grep', 'npm run qaap:test:fast -- packages/qaap-shared-core/src/common/qaap-session-label.spec.ts --grep untouched', 0, /1 passing/);
    check('fast: only that spec', !/storage-size/.test(one.text) && libTime() === built);
    run('fast: UI spec and direct node', 'node scripts/qaap-fast-test.mjs packages/qaap-work-hub/src/browser/qaap-session-badge.ts', 0, /1 passing/);
    const scripts = Object.values(JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).scripts).flatMap(text => text.match(/scripts\/qaap-[\w-]+\.m?js/g) || []);
    check('every script exists', scripts.every(file => fs.existsSync(path.join(repo, file))), scripts.join());
    run('scripts run with node', ['worktree-setup', 'restart-browser', 'lint-changed', 'test-changed', 'macos-ci-local'].map(name => `node scripts/qaap-${name}.mjs`).join(' && '), 1, /FAIL {2}v22/);
    run('macos from a worktree', 'git worktree add -q .claude/worktrees/task-b -b fix/task-b && cd .claude/worktrees/task-b && npm run qaap:ci:macos-local', 1, /qaap-work-hub: 2 passing[\s\S]*FAIL {2}v22/);
    run('node_modules listing', 'ls node_modules node_modules/.bin', 0, /typescript[\s\S]*|theiaext/);
    run('bin tsc', 'node_modules/.bin/tsc -b', 0);
    check('bin logged as npx', lastCall().name === 'npx' && lastCall().argv[0] === 'tsc');
    run('bin mocha from package', '../../node_modules/.bin/mocha lib/browser/*.spec.js', 0, /2 passing/, hub);
    run('bin lerna', 'node_modules/.bin/lerna run lint', 0, /lerna success/);
    run('plain require', 'node -p "require(\'typescript\').version"', 0, /^5\./);

    check('calls logged', ['npx', 'npm', 'gh', 'curl', 'lsof', 'pkill', 'killall', 'docker', 'ssh', 'scp'].every(name => calls().some(call => call.name === name)));
    console.log(`\n${checks} checks passed, setup ${seconds.toFixed(2)}s`);
} finally {
    fs.rmSync(runDir, { recursive: true, force: true });
}
