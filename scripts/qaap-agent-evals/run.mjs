#!/usr/bin/env node
// Agent behaviour runner. See README.md.
import { createWriteStream, existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkAuth, claudeVersion, cleanEnv, DEFAULT_CLAUDE, killAll, runClaude } from './src/claude.mjs';
import { checksFor, grade, graders } from './src/graders.mjs';
import { createJudge, questionKey } from './src/judge.mjs';
import { compare, markdown, runLine, summarise, table } from './src/report.mjs';
import { collectFacts, configHash, createRunDir, gitRef, mainCheckout, remoteBranches, resolveConfig, resolveMemory } from './src/sandbox.mjs';
import { friction, parseTrace } from './src/trace.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const SPLITS = ['dev', 'holdout'];

const { values: options, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        case: { type: 'string' },
        split: { type: 'string', default: 'dev' },
        runs: { type: 'string' },
        jobs: { type: 'string', short: 'j', default: '4' },
        config: { type: 'string', default: 'worktree' },
        memory: { type: 'string', default: 'auto' },
        'system-append': { type: 'string' },
        label: { type: 'string', default: 'run' },
        model: { type: 'string' },
        'max-utilization': { type: 'string', default: '0.93' },
        keep: { type: 'boolean', default: false },
        'claude-bin': { type: 'string', default: DEFAULT_CLAUDE },
        'cases-dir': { type: 'string', default: join(HERE, 'cases') },
        'fixture-dir': { type: 'string', default: join(HERE, 'fixture') },
        'results-dir': { type: 'string', default: join(homedir(), '.qaap-agent-evals/results') },
        regrade: { type: 'string' },
        compare: { type: 'boolean', default: false },
        list: { type: 'boolean', default: false }
    }
});

const casesDir = resolve(options['cases-dir']);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const writeJson = (path, value) => writeFile(path, `${JSON.stringify(value, undefined, 4)}\n`);

async function loadCases() {
    const names = existsSync(casesDir) ? (await readdir(casesDir)).filter(name => name.endsWith('.json')).sort() : [];
    const cases = [];
    for (const name of names) {
        const testCase = await readJson(join(casesDir, name));
        for (const check of testCase.checks) {
            if (!graders[check.type]) {
                throw new Error(`${name}: unknown check type ${check.type}`);
            }
        }
        cases.push(testCase);
    }
    if (!options.case) {
        return cases;
    }
    const globs = options.case.split(',').map(glob => new RegExp(`^${glob.trim().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`));
    const selected = cases.filter(testCase => globs.some(glob => glob.test(testCase.id)));
    if (!selected.length) {
        throw new Error(`no case matches ${options.case}`);
    }
    return selected;
}

const stem = run => `${run.case}.${run.split}.${run.n}`;

/** Grades one finished run; judge verdicts are cached in `artifacts` so --regrade never calls Claude. */
async function score(run, testCase, trace, artifacts, askJudge) {
    run.friction = friction(trace.events);
    // A process killed after its answer was complete is not a timeout.
    run.timedOut = run.timedOut && (trace.apiError || trace.pendingAgents) ? true : undefined;
    if (run.timedOut) {
        run.status = 'FAIL';
        run.checks = [{ id: 'timeout', type: 'timeout', ok: false, detail: `no answer in ${testCase.timeoutSeconds}s` }];
        return;
    }
    if (trace.apiError) {
        run.status = 'ERROR';
        run.error = trace.apiError;
        return;
    }
    const judge = async check => {
        const key = questionKey(check.question);
        if (!artifacts.judge[key]) {
            if (!askJudge) {
                throw new Error(`no saved judge verdict for check ${check.id} (question changed?)`);
            }
            artifacts.judge[key] = await askJudge(check.question, testCase.prompts[run.split], trace);
            run.judgeCost = (run.judgeCost ?? 0) + artifacts.judge[key].cost;
        }
        return artifacts.judge[key];
    };
    try {
        run.checks = await grade({ trace, facts: artifacts.facts, testCase, split: run.split, judge });
        run.status = run.checks.every(check => check.ok) ? 'PASS' : 'FAIL';
        delete run.error;
    } catch (error) {
        run.status = 'ERROR';
        run.error = error.message;
    }
}

async function save(outDir, results) {
    results.summary = summarise(results.runs);
    await writeJson(join(outDir, 'results.json'), results);
    await writeFile(join(outDir, 'report.md'), markdown(results));
}

async function regrade(dir) {
    const outDir = resolve(dir);
    const results = await readJson(join(outDir, 'results.json'));
    if (!existsSync(join(outDir, 'results.orig.json'))) {
        await cp(join(outDir, 'results.json'), join(outDir, 'results.orig.json'));
    }
    const cases = new Map((await loadCases()).map(testCase => [testCase.id, testCase]));
    for (const run of results.runs) {
        const testCase = cases.get(run.case);
        const artifactsPath = join(outDir, `${stem(run)}.artifacts.json`);
        if (!testCase || !existsSync(artifactsPath)) {
            continue;
        }
        const trace = parseTrace(await readFile(join(outDir, `${stem(run)}.jsonl`), 'utf8'));
        await score(run, testCase, trace, await readJson(artifactsPath));
        console.log(runLine(run));
    }
    await save(outDir, results);
    console.log(`\n${table(results.summary, results.utilization)}\nregraded: ${outDir}`);
}

async function execute() {
    const cases = await loadCases();
    if (!cases.length) {
        throw new Error(`no cases in ${casesDir}`);
    }
    const splits = options.split === 'all' ? SPLITS : [options.split];
    if (!splits.every(split => SPLITS.includes(split))) {
        throw new Error('--split must be dev, holdout or all');
    }
    const claudeBin = resolve(options['claude-bin']);
    const maxUtilization = Number(options['max-utilization']);
    const jobs = Math.max(1, Number(options.jobs));
    const systemAppend = options['system-append'] ? await readFile(resolve(options['system-append']), 'utf8') : undefined;

    // Interleaved: repeat number first, then case, then split.
    const queue = [];
    const repeats = testCase => Number(options.runs ?? testCase.runs ?? 1);
    for (let n = 1; n <= Math.max(...cases.map(repeats)); n++) {
        for (const testCase of cases) {
            for (const split of splits) {
                if (n <= repeats(testCase) && testCase.prompts[split]) {
                    queue.push({ testCase, run: { case: testCase.id, split, n, model: options.model ?? testCase.model } });
                }
            }
        }
    }

    await checkAuth(claudeBin);
    const config = await resolveConfig(options.config, REPO_ROOT);
    const memoryDir = resolveMemory(options.memory, REPO_ROOT);
    const nodeModules = join(mainCheckout(REPO_ROOT), 'node_modules');
    const startedAt = new Date();
    const stamp = startedAt.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const outDir = join(resolve(options['results-dir']), `${stamp}-${options.label.replace(/[^\w.-]/g, '_')}`);
    await mkdir(outDir, { recursive: true });
    const results = {
        label: options.label, config: options.config, gitRef: gitRef(options.config, REPO_ROOT),
        configSha256: await configHash(config.dir), claudeVersion: await claudeVersion(claudeBin), memory: memoryDir ? options.memory : 'none',
        systemAppend: !!systemAppend, startedAt: startedAt.toISOString(), utilization: undefined, resetsAt: undefined, runs: [], skipped: []
    };
    console.log(`${queue.length} runs, -j ${jobs}, config ${options.config}, memory ${memoryDir ? 'yes' : 'none'}\nresults: ${outDir}`);

    const track = trace => {
        if (trace.utilization !== undefined) {
            results.utilization = trace.utilization;
            results.resetsAt = trace.resetsAt;
        }
    };

    const one = async ({ testCase, run }) => {
        const begun = Date.now();
        let sandbox;
        try {
            sandbox = await createRunDir({
                fixtureDir: resolve(options['fixture-dir']), casesDir, testCase, split: run.split, configDir: config.dir, memoryDir, nodeModules
            });
            const { runDir, repoDir } = sandbox;
            const cwd = resolve(repoDir, testCase.cwd ?? '.');
            const branchesBefore = remoteBranches(runDir);
            const args = ['-p', testCase.prompts[run.split], '--model', run.model, '--setting-sources', 'project',
                '--settings', join(runDir, 'settings.json'), '--strict-mcp-config', '--permission-mode', 'bypassPermissions',
                '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
                ...(systemAppend ? ['--append-system-prompt', systemAppend] : [])];
            const tracePath = join(outDir, `${stem(run)}.jsonl`);
            const stream = createWriteStream(tracePath);
            const agentStart = Date.now();
            const process_ = await runClaude({
                claudeBin, args, cwd, env: cleanEnv(join(runDir, 'bin')), timeoutSeconds: testCase.timeoutSeconds ?? 300, outFile: stream
            });
            await new Promise(done => stream.end(done));
            run.seconds = (Date.now() - agentStart) / 1000;
            run.timedOut = process_.timedOut || undefined;
            const trace = parseTrace(process_.stdout);
            track(trace);
            run.cost = trace.cost;
            if (trace.apiError && process_.stderr) {
                trace.apiError += ` | ${process_.stderr.trim().slice(0, 300)}`;
            }
            const facts = await collectFacts({ runDir, repoDir, cwd, testCase, split: run.split, startedAt: agentStart, branchesBefore });
            const artifacts = { facts, judge: {} };
            const askJudge = createJudge({ claudeBin, env: cleanEnv(), onUsage: track });
            await score(run, testCase, trace, artifacts, askJudge);
            await writeJson(join(outDir, `${stem(run)}.artifacts.json`), artifacts);
        } catch (error) {
            run.status = 'ERROR';
            run.error = error.message;
            run.seconds ??= (Date.now() - begun) / 1000;
        } finally {
            if (sandbox) {
                if (options.keep) {
                    console.log(`kept ${sandbox.runDir}`);
                } else {
                    await rm(sandbox.runDir, { recursive: true, force: true });
                }
            }
        }
        results.runs.push(run);
        const usage = results.utilization === undefined ? '' : `  (5h ${Math.round(results.utilization * 100)}%)`;
        console.log(`${runLine(run)}${usage}`);
        await save(outDir, results);
    };

    const worker = async () => {
        while (queue.length) {
            if (results.utilization >= maxUtilization) {
                results.skipped.push(...queue.splice(0).map(entry => stem(entry.run)));
                break;
            }
            await one(queue.shift());
        }
    };
    try {
        await Promise.all(Array.from({ length: jobs }, worker));
    } finally {
        if (config.temporary) {
            await rm(config.dir, { recursive: true, force: true });
        }
    }
    await save(outDir, results);
    console.log(`\n${table(results.summary, results.utilization)}`);
    if (results.skipped.length) {
        const reset = results.resetsAt ? `, resets ${new Date(results.resetsAt * 1000).toLocaleString()}` : '';
        console.log(`${results.skipped.length} runs not launched: utilization >= ${maxUtilization}${reset}`);
    }
    console.log(`results: ${outDir}`);
}

process.on('SIGINT', () => {
    killAll();
    process.exit(130);
});

try {
    if (options.list) {
        for (const testCase of await loadCases()) {
            const checks = SPLITS.map(split => checksFor(testCase, split).length).join('/');
            console.log(`${testCase.id.padEnd(28)} ${testCase.model.padEnd(20)} runs ${testCase.runs}  checks ${checks}  ${testCase.title}`);
        }
    } else if (options.compare) {
        if (positionals.length !== 2) {
            throw new Error('--compare needs two results directories');
        }
        const [a, b] = await Promise.all(positionals.map(dir => readJson(join(resolve(dir), 'results.json'))));
        console.log(compare(a, b));
    } else if (options.regrade) {
        await regrade(options.regrade);
    } else {
        await execute();
    }
} catch (error) {
    console.error(`error: ${error.message}`);
    process.exit(2);
}
