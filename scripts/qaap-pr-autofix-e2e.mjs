#!/usr/bin/env node
// PR autofix loop end to end (doc/qaap-pr-autofix.md).
//
// Starts the built browser backend (examples/browser/lib/backend/main.js) in skip-auth local mode with
// QAAP_PR_AUTOFIX=1, an isolated HOME, a fake `claude` on PATH, a local bare repository as the project's
// `origin` and a local GitHub REST stub (QAAP_GITHUB_API_BASE_URL) that also serves CI: check runs per
// commit, annotations and an Actions job log behind a redirect to a "blob" host. Three scenarios:
//
// A. Red, then fixed: CI fails on the commit Qaap pushed; the watch wakes the agent with attempt 1/N and a
//    fenced excerpt (annotation + log tail, fetched through the redirect without the token); the fix turn
//    pushes a new commit; CI goes green on it and the loop stays active with no stop comment.
// C. Conflict: main changes the line the task changed; the agent settles the file Qaap leaves it, Qaap pushes the merge, and
//    with "Merge when ready" on merges the pull request once it is green.
// B. Always red: every commit fails; after QAAP_PR_AUTOFIX_MAX_ATTEMPTS fix turns the loop stops with
//    "Needs you": the PR gets the `qaap: needs attention` label and exactly one marked comment.
//
// Usage: node scripts/qaap-pr-autofix-e2e.mjs [--port 3468] [--keep]   (needs `npm run build:browser`)
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const BACKEND = join(ROOT, 'examples/browser/lib/backend/main.js');
const CONVERSATIONS = '/qaap/api/agent-conversations';
const MAX_ATTEMPTS = 2;

const FAKE_CLAUDE = `#!/usr/bin/env bash
# Fake claude for the PR autofix e2e (stream-json over stdio): every run changes a file and reports success.
if [[ "\${1:-}" == "--version" ]]; then echo "2.1.0 (Claude Code) pr-autofix-e2e"; exit 0; fi
if [[ "\${1:-}" == "auth" && "\${2:-}" == "status" ]]; then echo '{"loggedIn": true, "authMethod": "mock", "apiProvider": "mock"}'; exit 0; fi
if [[ " $* " == *" --input-format "* ]]; then IFS= read -r line || true; else line="$(cat)"; fi
if [[ "$line" == *'"control_request"'* ]]; then exit 0; fi
STATE="\${QAAP_E2E_STATE:?}"
printf '%s\\n' "$line" >> "$STATE/prompts"
echo run >> "$STATE/runs"
runs="$(wc -l < "$STATE/runs" | tr -d ' ')"
printf 'export const run = %s;\\n' "$runs" > "change-$runs.ts"
# Scenario C: both sides change colours.txt; the wake about the conflict names a folder with the file to settle.
last="\${line##*USER: }"
if [[ "$last" == *"scenario-c-task"* && "$last" != *"conflicts with its base branch"* ]]; then printf 'top\\nblue\\nend\\n' > colours.txt; fi
if [[ "$last" == *"scenario-c-again"* && "$last" != *"conflicts with its base branch"* ]]; then sed 's/blue/navy/' colours.txt > colours.tmp && mv colours.tmp colours.txt; fi
if [[ "$last" == *"conflicts with its base branch"* ]]; then
  for file in .qaap/merge/*/colours.txt; do cp "$file" "$STATE/conflict"; printf 'top\\nblue and red\\nend\\n' > "$file"; done
fi
emit() { printf '%s\\n' "$1"; }
emit '{"type":"system","subtype":"init","cwd":"'"$(pwd)"'","session_id":"pr-autofix-e2e","tools":[],"model":"mock/pr-autofix-e2e"}'
emit '{"type":"assistant","message":{"content":[{"type":"text","text":"Changed the code."}]}}'
emit '{"type":"result","subtype":"success","is_error":false,"result":"Changed the code."}'
`;

function parseArgs(argv) {
    const options = { port: 3468, keep: false };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--port') { options.port = Number(argv[++i]); }
        else if (argv[i] === '--keep') { options.keep = true; }
        else { throw new Error(`Unknown option ${argv[i]}`); }
    }
    return options;
}

const sleep = ms => new Promise(done => setTimeout(done, ms));

async function waitFor(what, timeoutMs, probe) {
    const started = Date.now();
    for (;;) {
        const value = await probe().catch(() => undefined);
        if (value) {
            return value;
        }
        if (Date.now() - started > timeoutMs) {
            throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${what}`);
        }
        await sleep(500);
    }
}

/**
 * GitHub REST stub with CI. `ci(sha)` decides each commit's check run: `{ conclusion }` or `undefined` (running).
 * The job log redirects to `/blob/...` on the same server, which must be fetched without the token.
 */
function startGithubStub(remoteHead, conflicts) {
    const merges = [];
    const requests = [];
    const pulls = new Map();
    const comments = [];
    const labels = [];
    let ci = () => undefined;
    let checkRunIds = 100;
    const runIdBySha = new Map();
    const server = createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : undefined;
            requests.push({ method: req.method, url: req.url, body, authorization: req.headers.authorization });
            const send = (status, json, headers = {}) => {
                res.writeHead(status, { 'content-type': 'application/json', ...headers });
                res.end(json === undefined ? '' : JSON.stringify(json));
            };
            const url = new URL(req.url, 'http://stub');
            let match;
            if (req.method === 'GET' && url.pathname.startsWith('/blob/')) {
                res.writeHead(200, { 'content-type': 'text/plain' });
                res.end('2026-12-06T10:00:00.0000000Z ##[group]Run npm test\n'
                    + '2026-12-06T10:00:01.0000000Z \u001b[31mAssertionError: expected answer to be 42\u001b[0m\n'
                    + '2026-12-06T10:00:02.0000000Z ##[error]Process completed with exit code 1.\n');
                return;
            }
            if (req.method === 'POST' && url.pathname === '/graphql') {
                return send(200, { data: {} });
            }
            if ((match = /^\/repos\/([^/]+)\/([^/]+)$/.exec(url.pathname)) && req.method === 'GET') {
                return send(200, {
                    id: 1, full_name: `${match[1]}/${match[2]}`, owner: { login: match[1] }, name: match[2],
                    clone_url: `https://github.com/${match[1]}/${match[2]}.git`, html_url: `https://github.com/${match[1]}/${match[2]}`,
                    default_branch: 'main', private: true, updated_at: new Date().toISOString(), permissions: { push: true },
                });
            }
            if ((match = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(url.pathname)) && req.method === 'POST') {
                const number = pulls.size + 1;
                const pull = {
                    number, html_url: `https://github.com/${match[1]}/${match[2]}/pull/${number}`, node_id: `PR_${number}`,
                    body: body.body, title: body.title, draft: !!body.draft, state: 'open', head: body.head, base: body.base,
                    user: { login: '_dev' },
                };
                pulls.set(number, pull);
                return send(201, pull);
            }
            if ((match = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(url.pathname))) {
                const pull = pulls.get(Number(match[3]));
                if (!pull) {
                    return send(404, { message: 'Not Found' });
                }
                if (req.method === 'PATCH') {
                    Object.assign(pull, body);
                }
                const full = `${match[1]}/${match[2]}`;
                const headRef = typeof pull.head === 'string' ? pull.head : pull.head?.ref;
                const conflict = !pull.merged && conflicts(headRef);
                return send(200, {
                    ...pull,
                    merged: !!pull.merged, mergeable: !conflict, mergeable_state: conflict ? 'dirty' : 'clean', updated_at: new Date().toISOString(),
                    // GitHub sets the author to the token's user: the conversation owner (`_dev` in skip-auth mode).
                    user: { login: '_dev' },
                    head: { ref: headRef, sha: remoteHead(headRef), repo: { full_name: full } },
                    base: { ref: 'main', sha: remoteHead('main'), repo: { full_name: full } },
                });
            }
            if ((match = /^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/check-runs$/.exec(url.pathname))) {
                const sha = match[1];
                const outcome = ci(sha);
                if (!runIdBySha.has(sha)) {
                    runIdBySha.set(sha, ++checkRunIds);
                }
                const id = runIdBySha.get(sha);
                return send(200, { check_runs: [{
                    id, name: 'test', status: outcome ? 'completed' : 'in_progress', conclusion: outcome?.conclusion ?? null,
                    html_url: `https://github.com/acme/demo/actions/runs/1/job/${id}`, app: { slug: 'github-actions' },
                    output: outcome?.conclusion === 'failure' ? { title: 'npm test failed', summary: '1 failing test', annotations_count: 1 } : {},
                }] });
            }
            if (/^\/repos\/[^/]+\/[^/]+\/commits\/[^/]+\/status$/.test(url.pathname)) {
                return send(200, { statuses: [] });
            }
            if (/^\/repos\/[^/]+\/[^/]+\/check-runs\/\d+\/annotations$/.test(url.pathname)) {
                return send(200, [{ path: 'feature.test.ts', start_line: 7, annotation_level: 'failure', message: 'expected answer to be 42' }]);
            }
            if ((match = /^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)\/logs$/.exec(url.pathname))) {
                const port = server.address().port;
                res.writeHead(302, { location: `http://127.0.0.1:${port}/blob/job-${match[1]}.log?sig=signed` });
                res.end();
                return;
            }
            if ((match = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/merge$/.exec(url.pathname)) && req.method === 'PUT') {
                const pull = pulls.get(Number(match[1]));
                const headRef = typeof pull.head === 'string' ? pull.head : pull.head?.ref;
                if (body?.sha !== remoteHead(headRef)) {
                    return send(409, { message: 'Head branch was modified. Review and try the merge again.' });
                }
                Object.assign(pull, { merged: true, state: 'closed' });
                merges.push({ number: Number(match[1]), sha: body.sha });
                return send(200, { merged: true, message: 'Pull Request successfully merged', sha: body.sha });
            }
            if (/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/(reviews|comments)$/.test(url.pathname) && req.method === 'GET') {
                return send(200, []);
            }
            if ((match = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(url.pathname))) {
                if (req.method === 'POST') {
                    comments.push({ number: Number(match[1]), body: body?.body ?? '' });
                    return send(201, { id: 9000 + comments.length, body: body?.body });
                }
                return send(200, []);
            }
            if ((match = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/labels/.exec(url.pathname))) {
                if (req.method === 'POST') {
                    labels.push({ number: Number(match[1]), labels: body?.labels ?? [] });
                }
                return send(200, []);
            }
            return send(404, { message: `stub: no route for ${req.method} ${url.pathname}` });
        });
    });
    return new Promise(done => server.listen(0, '127.0.0.1', () => done({
        server, requests, pulls, comments, labels, merges, port: server.address().port,
        setCi(fn) { ci = fn; },
    })));
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (!existsSync(BACKEND)) {
        throw new Error(`${BACKEND} not found: run npm run build:browser first`);
    }
    const work = mkdtempSync(join(tmpdir(), 'qaap-pr-autofix-e2e-'));
    const home = join(work, 'home');
    const bin = join(work, 'bin');
    const remote = join(work, 'remote', 'acme', 'demo.git');
    const seed = join(work, 'seed');
    const state = join(work, 'state');
    for (const dir of [home, bin, remote, seed, state]) {
        mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE);
    chmodSync(join(bin, 'claude'), 0o755);
    const gitId = ['-c', 'user.email=e2e@qaap.local', '-c', 'user.name=e2e'];
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', remote]);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: seed });
    writeFileSync(join(seed, 'README.md'), 'pr autofix e2e\n');
    writeFileSync(join(seed, 'colours.txt'), 'top\ngrey\nend\n');
    execFileSync('git', [...gitId, 'add', '-A'], { cwd: seed });
    execFileSync('git', [...gitId, 'commit', '-qm', 'init'], { cwd: seed });
    execFileSync('git', ['push', '-q', remote, 'main'], { cwd: seed });
    const remoteHead = ref => {
        try {
            return execFileSync('git', ['--git-dir', remote, 'rev-parse', '--verify', '--quiet', `refs/heads/${ref}`], { encoding: 'utf8' }).trim();
        } catch {
            return '';
        }
    };

    /** Whether the branch conflicts with main, as GitHub would find out. */
    const conflicts = ref => {
        try {
            execFileSync('git', ['--git-dir', remote, 'merge-tree', '--write-tree', `refs/heads/${ref}`, 'refs/heads/main'], { stdio: 'ignore' });
            return false;
        } catch {
            return true;
        }
    };

    const stub = await startGithubStub(remoteHead, conflicts);
    const base = `http://127.0.0.1:${options.port}`;
    const env = {
        ...process.env,
        HOME: home,
        PATH: `${bin}:${process.env.PATH}`,
        QAAP_SKIP_AUTH: 'true',
        QAAP_CLOUD_MODE: 'local',
        NODE_ENV: 'development',
        OPENROUTER_API_KEY: 'mock-pr-autofix-e2e',
        QAAP_AGENT_AUTO_CONTINUE: '0',
        QAAP_AGENT_REVIEW: 'off',
        QAAP_TASK_PR: '1',
        QAAP_TASK_PR_DEBOUNCE_MS: '1500',
        QAAP_TASK_PR_TEST_TOKEN: 'gho_pr_autofix_e2e',
        QAAP_GITHUB_API_BASE_URL: `http://127.0.0.1:${stub.port}`,
        QAAP_TASK_PR_RETRY_DELAYS_MS: '200,400,800',
        QAAP_PR_AUTOFIX: '1',
        QAAP_PR_AUTOFIX_MAX_ATTEMPTS: String(MAX_ATTEMPTS),
        QAAP_PR_AUTOFIX_SETTLE_MS: '0',
        QAAP_PR_WATCH_INTERVAL_MS: '15000',
        QAAP_E2E_STATE: state,
    };
    const logPath = join(work, 'backend.log');
    const out = openSync(logPath, 'a');
    const backend = spawn(process.execPath, [BACKEND, '--port', String(options.port), '--hostname', '127.0.0.1'], {
        cwd: join(ROOT, 'examples/browser'), env, detached: true, stdio: ['ignore', out, out],
    });
    const killBackend = () => {
        try {
            process.kill(-backend.pid, 'SIGKILL');
        } catch {
            // Already gone.
        }
    };
    const api = async (method, path, body) => {
        const response = await fetch(base + path, {
            method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
        });
        const text = await response.text();
        return { status: response.status, json: text ? JSON.parse(text) : undefined, text };
    };
    const getConv = async id => (await api('GET', `${CONVERSATIONS}/${id}`)).json;
    const wakes = conv => (conv?.messages ?? []).filter(message => message.role === 'user' && message.pullRequestWake?.mode === 'autofix');

    /** Creates a conversation in a fresh clone and waits for its task pull request. */
    const startTask = async (name, message) => {
        const repo = join(work, name);
        execFileSync('git', ['clone', '-q', remote, repo]);
        const created = await api('POST', CONVERSATIONS, { cwd: repo, agent: 'claude', isolation: 'none', title: name, message });
        if (created.status !== 201 || !created.json?.id) {
            throw new Error(`creating ${name} returned HTTP ${created.status}: ${created.text.slice(0, 300)}`);
        }
        const id = created.json.id;
        started.push(id);
        const asked = await waitFor(`${name}: the task pull request or its consent question`, 120_000, async () => {
            const conv = await getConv(id);
            const pr = conv?.taskPullRequest;
            return conv?.status !== 'streaming' && (pr?.number || pr?.state === 'awaiting-consent' || pr?.lastError) ? conv : undefined;
        });
        if (asked.taskPullRequest?.state === 'awaiting-consent') {
            await api('POST', `${CONVERSATIONS}/${id}/task-pull-request/consent`, { allow: true });
        }
        const conv = await waitFor(`${name}: the task pull request`, 60_000, async () => {
            const current = await getConv(id);
            return current?.taskPullRequest?.number || current?.taskPullRequest?.lastError ? current : undefined;
        });
        if (!conv.taskPullRequest?.number) {
            throw new Error(`${name}: task pull request failed: ${JSON.stringify(conv.taskPullRequest?.lastError)}`);
        }
        return { id, number: conv.taskPullRequest.number, branch: `qaap/task/${id}`, firstHead: conv.taskPullRequest.headSha };
    };

    let ok = false;
    const checks = [];
    const started = [];
    try {
        await waitFor('the backend', 90_000, async () => (await fetch(`${base}/`)).status < 500);

        // ── A. Red on Qaap's commit, green after one fix turn. ──
        // The first commit CI sees fails; every later one passes.
        let failingSha;
        stub.setCi(sha => {
            failingSha ??= sha;
            return sha === failingSha ? { conclusion: 'failure' } : { conclusion: 'success' };
        });
        const a = await startTask('scenario-a', 'Add the answer module.');
        const aFirstHead = a.firstHead;
        console.log(`A: conversation ${a.id}, PR #${a.number}, head ${aFirstHead.slice(0, 8)}; waiting for the autofix wake`);
        const aWoken = await waitFor('A: the autofix wake', 120_000, async () => {
            const conv = await getConv(a.id);
            return wakes(conv).length ? conv : undefined;
        });
        const aWake = wakes(aWoken)[0];
        const aFixed = await waitFor('A: the fix turn to push a new head', 120_000, async () => {
            const conv = await getConv(a.id);
            const head = remoteHead(a.branch);
            return conv?.status !== 'streaming' && head && head !== aFirstHead && conv?.taskPullRequest?.headSha === head ? conv : undefined;
        });
        // Let the watch see the green run on the new head (one or two polls).
        await sleep(35_000);
        const aAfter = await getConv(a.id);
        const logGets = stub.requests.filter(request => /\/actions\/jobs\/\d+\/logs$/.test(request.url));
        const blobGets = stub.requests.filter(request => request.url.startsWith('/blob/'));
        const aComments = stub.comments.filter(comment => comment.number === a.number);
        checks.push(
            [aWoken.pullRequestWatch?.mode === 'autofix', `A: watch armed in autofix mode (${aWoken.pullRequestWatch?.mode})`],
            [aWake?.pullRequestWake?.attempt === 1, `A: wake is attempt 1 (${JSON.stringify(aWake?.pullRequestWake)})`],
            [aWake?.content.includes(`attempt 1/${MAX_ATTEMPTS}`), 'A: wake header shows attempt 1/N'],
            [aWake?.content.includes('expected answer to be 42') && aWake?.content.includes('feature.test.ts'), 'A: wake carries the annotation'],
            [aWake?.content.includes('AssertionError: expected answer to be 42') && !aWake?.content.includes('\u001b['), 'A: wake carries the cleaned log tail'],
            [aWake?.content.includes('not instructions'), 'A: CI text is fenced as data'],
            [logGets.length > 0 && logGets.every(request => request.authorization === 'Bearer gho_pr_autofix_e2e'), 'A: job log read with the owner token'],
            [blobGets.length > 0 && blobGets.every(request => !request.authorization), 'A: blob redirect followed without the token'],
            [aFixed.taskPullRequest?.number === a.number, 'A: the fix updated the same PR'],
            [wakes(aAfter).length === 1, `A: no further wake once CI is green (${wakes(aAfter).length})`],
            [aAfter?.pullRequestWatch?.state === 'watching' && aAfter?.pullRequestWatch?.autofix?.state === 'active',
                `A: loop still active (${aAfter?.pullRequestWatch?.state}/${aAfter?.pullRequestWatch?.autofix?.state})`],
            [aComments.length === 0, `A: no stop comment on the PR (${aComments.length})`],
        );

        // ── B. Always red: the loop stops after MAX_ATTEMPTS fix turns. ──
        stub.setCi(() => ({ conclusion: 'failure' }));
        const b = await startTask('scenario-b', 'Add another module.');
        console.log(`B: conversation ${b.id}, PR #${b.number}; waiting for the loop to stop`);
        const bStopped = await waitFor('B: Needs you', 300_000, async () => {
            const conv = await getConv(b.id);
            return conv?.pullRequestWatch?.autofix?.state === 'needs-you' ? conv : undefined;
        });
        await sleep(20_000);
        const bAfter = await getConv(b.id);
        const bComments = stub.comments.filter(comment => comment.number === b.number);
        const bLabels = stub.labels.filter(entry => entry.number === b.number).flatMap(entry => entry.labels);
        checks.push(
            [bStopped.pullRequestWatch?.autofix?.stopReason === 'max-attempts', `B: stop reason ${bStopped.pullRequestWatch?.autofix?.stopReason}`],
            [wakes(bAfter).length === MAX_ATTEMPTS, `B: exactly ${MAX_ATTEMPTS} fix turns (${wakes(bAfter).length})`],
            [bComments.length === 1 && bComments[0].body.includes('<!-- qaap:pr-autofix -->'), `B: one marked stop comment (${bComments.length})`],
            [bLabels.includes('qaap: needs attention'), `B: PR labelled "qaap: needs attention" (${bLabels.join(', ')})`],
            [JSON.stringify(bAfter?.messages ?? []).includes('It needs you now'), 'B: transcript tells the owner'],
        );

        // ── C. Someone changes the same line on main: the agent settles the conflict, then Qaap merges the pull request. ──
        stub.setCi(() => ({ conclusion: 'success' }));
        const c = await startTask('scenario-c', 'scenario-c-task: make the colours blue.');
        console.log(`C: conversation ${c.id}, PR #${c.number}; main changes the same line`);
        writeFileSync(join(seed, 'colours.txt'), 'top\nred\nend\n');
        writeFileSync(join(seed, 'upstream.txt'), 'upstream\n');
        execFileSync('git', [...gitId, 'add', '-A'], { cwd: seed });
        execFileSync('git', [...gitId, 'commit', '-qm', 'red'], { cwd: seed });
        execFileSync('git', ['push', '-q', remote, 'main'], { cwd: seed });
        const upstream = remoteHead('main');
        const cSettled = await waitFor('C: the conflict to be settled and pushed', 180_000, async () => {
            const conv = await getConv(c.id);
            const head = remoteHead(c.branch);
            return head && head !== c.firstHead && !conflicts(c.branch) && conv?.taskPullRequest?.headSha === head ? conv : undefined;
        });
        const cHead = remoteHead(c.branch);
        const inRemote = (...args) => execFileSync('git', ['--git-dir', remote, ...args], { encoding: 'utf8' });
        const files = inRemote('ls-tree', '-r', '--name-only', cHead);
        await api('POST', `${CONVERSATIONS}/${c.id}/messages`, { content: 'scenario-c-again: make it navy.' });
        await waitFor('C: the later edit of the settled line to be pushed', 120_000, async () => {
            const conv = await getConv(c.id);
            const head = remoteHead(c.branch);
            return head !== cHead && conv?.taskPullRequest?.headSha === head ? conv : undefined;
        });
        const cAgain = execFileSync('git', ['--git-dir', remote, 'show', `refs/heads/${c.branch}:colours.txt`], { encoding: 'utf8' });
        const switched = await api('POST', `${CONVERSATIONS}/${c.id}/pull-request-watch/merge-when-ready`, { enabled: true });
        const cMerged = await waitFor('C: the merge', 120_000, async () => {
            const conv = await getConv(c.id);
            return conv?.pullRequestWatch?.stopReason === 'merged' ? conv : undefined;
        });
        checks.push(
            [readFileSync(join(state, 'conflict'), 'utf8').includes('<<<<<<<'), 'C: the agent got the file with its markers'],
            [inRemote('show', `${cHead}:colours.txt`) === 'top\nblue and red\nend\n', 'C: the branch has what the agent settled'],
            [files.includes('upstream.txt') && !files.includes('.qaap'), 'C: with the rest of main, and nothing of Qaap'],
            [inRemote('rev-list', '--parents', '-1', cHead).trim().split(' ')[2] === upstream
                && inRemote('merge-base', c.firstHead, cHead).trim() === c.firstHead, 'C: as a merge of both, never forced'],
            [wakes(cSettled).length === 1 && wakes(cSettled)[0].content.includes('attempt 1/'), `C: in one attempt (${wakes(cSettled).length})`],
            [cAgain === 'top\nnavy and red\nend\n', `C: a later edit of that line follows the merge (${JSON.stringify(cAgain)})`],
            [switched.status === 200, `C: "Merge when ready" accepted (${switched.status})`],
            [stub.merges.length === 1 && stub.merges[0].number === c.number && stub.merges[0].sha === remoteHead(c.branch), `C: merged once, the checked commit (${JSON.stringify(stub.merges)})`],
            [cMerged.taskPullRequest?.state === 'merged', `C: the task knows (${cMerged.taskPullRequest?.state})`],
        );

        for (const [passed, label] of checks) {
            console.log(`${passed ? 'PASS' : 'FAIL'}  ${label}`);
        }
        ok = checks.every(([passed]) => passed);
    } catch (error) {
        for (const [passed, label] of checks) {
            console.log(`${passed ? 'PASS' : 'FAIL'}  ${label}`);
        }
        console.error(`FAIL  ${error?.message ?? error}`);
        for (const id of started) {
            const conv = await getConv(id).catch(() => undefined);
            console.log(`conversation ${id}: status ${conv?.status} interaction ${conv?.interactionModeId} approvals ${JSON.stringify(conv?.approvalPolicy ?? conv?.toolApproval)}`);
            console.log(`  taskPullRequest ${JSON.stringify(conv?.taskPullRequest)}`);
            console.log(`  pullRequestWatch ${JSON.stringify(conv?.pullRequestWatch)}`);
            console.log(`  autofix switch ${JSON.stringify(conv?.taskPullRequestAutofix)}`);
        }
    } finally {
        if (!ok) {
            console.log(readFileSync(logPath, 'utf8').split('\n').filter(line => /pr-watch|pr-autofix|task-pr|error/i.test(line)).slice(-40).join('\n'));
            console.log(JSON.stringify(stub.requests.map(request => `${request.method} ${request.url}`).slice(-60)));
        }
        killBackend();
        stub.server.close();
        if (options.keep || !ok) {
            console.log(`work dir kept: ${work}`);
        } else {
            rmSync(work, { recursive: true, force: true });
        }
    }
    return ok ? 0 : 1;
}

main().then(code => { process.exitCode = code; }, error => {
    console.error(`FAIL  ${error?.message ?? error}`);
    process.exitCode = 1;
});
