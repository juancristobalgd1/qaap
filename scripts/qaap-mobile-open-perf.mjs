#!/usr/bin/env node
// Mobile "open a conversation" performance harness: how long from the tap on a conversation until its
// content is on screen, until it stops changing, and how much the page moves in between.
//
// Starts the built browser backend (examples/browser/lib/backend/main.js) in skip-auth local mode with an
// isolated HOME seeded with synthetic conversations whose size and shape follow real ones:
//
//   a  30 messages, about 330 trace events, about 2.2 MB of JSON (large tool results)
//   b   6 messages, about 260 trace events, about 1 MB (more than half of it reasoning)
//   c   4 messages, small
//
// Chromium opens the app as a phone (375x812, touch, DPR 3), and once the app is idle the CPU is throttled
// (4x) and the network set to a 4G profile (9 Mbps, 100 ms RTT). Every case is opened from the list:
//
//   cold  the first open after a page reload; nothing prefetched it
//   busy  the same, tapped right after opening the list, while the list prefetches its first 8 conversations
//         (five more of about 1 MB are seeded for that)
//   warm  back to a conversation already opened in this page
//   fling fast touch swipes up and back down through the open conversation: frames where rows jump, where part of the
//         screen is empty, and rows rebuilt or resized while they are on screen (case d is one long task, e 80 messages)
//
// After a cold open it also scrolls up through the conversation (`readUp`): how far rows land from where the
// gesture should have put them, and how often the app corrected the scroll itself (on iOS that stops the inertia).
//
// Per open: first content, stable (300 ms without a DOM or scroll change), settled (1.5 s without changes and
// no conversation request pending), long tasks, bytes, layout shifts, and how far visible rows moved after the
// first paint. `settled` catches a late rebuild that `stable` misses.
//
// Usage: node scripts/qaap-mobile-open-perf.mjs [--port 3478] [--cpu 4] [--runs 3] [--cases a,b,c] [--out result.json]
//        [--modes cold,busy,warm] [--profile dir] [--shots dir] [--swipes 9] [--verbose]   (needs `npm run build:browser`)
//
// QAAP_PERF_CHROMIUM=<path> uses that browser binary instead of the one Playwright installs.
import { spawn, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const ROOT = resolve(import.meta.dirname, '..');
const BACKEND = join(ROOT, 'examples/browser/lib/backend/main.js');
const TRANSCRIPT = '.theia-mobile-agent-transcript';
const NETWORK_4G = { offline: false, latency: 100, downloadThroughput: 9_000_000 / 8, uploadThroughput: 3_000_000 / 8 };
const NETWORK_OFF = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
const CASES = {
    a: { id: 'perf-a-0001', title: 'Perf case A thirty messages', pairs: 15, events: 330, bytes: 2_200_000, thoughtShare: 0.12 },
    b: { id: 'perf-b-0001', title: 'Perf case B long thoughts', pairs: 3, events: 260, bytes: 1_030_000, thoughtShare: 0.55 },
    c: { id: 'perf-c-0001', title: 'Perf case C small', pairs: 2, events: 12, bytes: 16_000, thoughtShare: 0.2 },
    d: { id: 'perf-d-0001', title: 'Perf case D one long task', pairs: 1, events: 300, bytes: 900_000, thoughtShare: 0.3 },
    e: { id: 'perf-e-0001', title: 'Perf case E eighty messages', pairs: 40, events: 400, bytes: 1_200_000, thoughtShare: 0.3 },
};
/** Neighbours of the cases in the list: only the `busy` mode downloads them. */
const FILLERS = Array.from({ length: 5 }, (_, index) => ({
    id: `perf-x-000${index}`, title: `Filler conversation ${index + 1}`, pairs: 8, events: 160, bytes: 1_000_000, thoughtShare: 0.2,
}));

function parseArgs(argv) {
    const options = { port: 3478, cpu: 4, runs: 3, cases: ['a', 'b', 'c'], modes: ['cold', 'busy', 'warm'], out: undefined, profile: undefined, shots: undefined, swipes: 9, verbose: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--port') { options.port = Number(argv[++i]); }
        else if (arg === '--cpu') { options.cpu = Number(argv[++i]); }
        else if (arg === '--runs') { options.runs = Number(argv[++i]); }
        else if (arg === '--cases') { options.cases = argv[++i].split(','); }
        else if (arg === '--out') { options.out = resolve(argv[++i]); }
        else if (arg === '--modes') { options.modes = argv[++i].split(','); }
        else if (arg === '--profile') { options.profile = resolve(argv[++i]); }
        else if (arg === '--shots') { options.shots = resolve(argv[++i]); }
        else if (arg === '--swipes') { options.swipes = Number(argv[++i]); }
        else if (arg === '--verbose') { options.verbose = true; }
        else { throw new Error(`Unknown option ${arg}`); }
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
        await sleep(100);
    }
}

/** Deterministic text so every run and every build measures the same documents. */
function createTextSource(seed) {
    let state = seed;
    const random = () => {
        state = (state * 1664525 + 1013904223) % 4294967296;
        return state / 4294967296;
    };
    const words = ('the build reads a config file and writes output for each module while tests check that session state '
        + 'stays stable when a request returns early because cache keys include version numbers from package data').split(' ');
    const pick = list => list[Math.floor(random() * list.length)];
    const sentence = () => {
        const length = 6 + Math.floor(random() * 12);
        const text = Array.from({ length }, () => pick(words)).join(' ');
        return `${text[0].toUpperCase()}${text.slice(1)}.`;
    };
    const fill = (chars, line) => {
        const parts = [];
        for (let size = 0; size < chars;) {
            const next = line();
            parts.push(next);
            size += next.length + 1;
        }
        return parts.join('\n').slice(0, Math.max(1, Math.floor(chars)));
    };
    return {
        random, pick, sentence,
        prose: chars => fill(chars, () => `${sentence()} ${sentence()}\n`),
        output: chars => fill(chars, () => `src/${pick(words)}/${pick(words)}-${pick(words)}.ts:${1 + Math.floor(random() * 900)}: const ${pick(words)} = ${pick(words)}(${Math.floor(random() * 1e6)});`),
    };
}

const TOOLS = [
    ['Bash', text => ({ command: `npm run ${text.pick(['test', 'lint', 'compile', 'check'])} -- ${text.pick(['core', 'shell', 'api'])}`, description: 'Run a project script' })],
    ['Read', text => ({ file_path: `/repo/src/${text.pick(['main', 'cache', 'session', 'router'])}.ts` })],
    ['Grep', text => ({ pattern: text.pick(['createSession', 'readConfig', 'onDidChange']), path: '/repo/src' })],
    ['Edit', text => ({ file_path: `/repo/src/${text.pick(['main', 'cache'])}.ts`, old_string: 'const before = 1;', new_string: 'const after = 2;' })],
    ['WebFetch', () => ({ url: 'https://example.com/docs', prompt: 'Summarize the page' })],
    ['mcp__docs__search', text => ({ query: text.sentence() })],
];

function answerMarkdown(text, turn) {
    return `## Result of step ${turn}\n\n${text.prose(420)}\n\n- **First:** ${text.sentence()}\n- **Second:** \`readConfig()\` ${text.sentence()}\n`
        + `- **Third:** ${text.sentence()}\n\n\`\`\`ts\nexport function step${turn}(input: string): string {\n    return input.trim();\n}\n\`\`\`\n\n`
        + `| File | Change |\n| --- | --- |\n| src/main.ts | ${text.pick(['added', 'removed'])} |\n| src/cache.ts | updated |\n\n${text.prose(300)}`;
}

function createConversation(spec, cwd, now, ordinal) {
    const text = createTextSource(7919 * (ordinal + 1));
    const perTurn = Math.floor(spec.events / spec.pairs);
    const thoughtsPerTurn = Math.max(1, Math.floor(perTurn * 0.25));
    const toolsPerTurn = Math.max(1, perTurn - thoughtsPerTurn - 2);
    const payload = spec.bytes * 0.9;
    const thoughtChars = payload * spec.thoughtShare / (thoughtsPerTurn * spec.pairs);
    const toolChars = payload * (1 - spec.thoughtShare) / (toolsPerTurn * spec.pairs);
    const messages = [];
    const start = now - spec.pairs * 600_000 - ordinal * 1000;
    for (let turn = 0; turn < spec.pairs; turn++) {
        const at = start + turn * 600_000;
        const userId = `${spec.id}-u${turn}`;
        messages.push({ id: userId, role: 'user', content: `Request ${turn + 1}: ${text.sentence()} ${text.sentence()}`, createdAt: at });
        const traceEvents = [];
        const answer = answerMarkdown(text, turn + 1);
        const every = Math.max(1, Math.floor(toolsPerTurn / thoughtsPerTurn));
        let thoughts = 0;
        for (let tool = 0; tool < toolsPerTurn; tool++) {
            const eventAt = at + 1000 + tool * 2000;
            if (tool % every === 0 && thoughts < thoughtsPerTurn) {
                // Varied sizes, same mean: real reasoning blocks go from a line to several screens.
                traceEvents.push({ type: 'thought', id: `th-${turn}-${thoughts++}`, content: text.prose(thoughtChars * (0.3 + text.random() * 1.4)), status: 'completed', startedAt: eventAt, finishedAt: eventAt + 700 });
            }
            if (tool === Math.floor(toolsPerTurn / 2)) {
                traceEvents.push({ type: 'assistant_text', id: `mid-${turn}`, content: `${text.sentence()} ${text.sentence()}`, status: 'completed' });
            }
            const [name, args] = TOOLS[Math.floor(text.random() * TOOLS.length)];
            const failed = tool % 11 === 10;
            // An edit answers with a short snippet; the other tools carry the bytes.
            const outputChars = name === 'Edit' ? 500 : toolChars * 1.2 * (0.1 + text.random() * 1.8);
            traceEvents.push({
                type: 'tool_call', id: `tool-${ordinal}-${turn}-${tool}`, name, args: JSON.stringify(args(text)), status: failed ? 'failed' : 'completed',
                result: `${failed ? 'Error: command failed with exit code 1\n' : ''}${text.output(outputChars)}`,
                startedAt: eventAt + 800, finishedAt: eventAt + 1900,
            });
        }
        traceEvents.push({ type: 'assistant_text', id: `final-${turn}`, content: answer, status: 'completed' });
        messages.push({ id: `${spec.id}-g${turn}`, role: 'agent', content: answer, createdAt: at + 1000, runUserMessageId: userId, runFinishedAt: at + 120_000, traceEvents });
    }
    return { id: spec.id, cwd, agentId: 'claude', title: spec.title, status: 'idle', createdAt: start, updatedAt: now - ordinal * 1000, messages };
}

/** Runs in the page before any app script: samples each frame of the open that is being measured. */
function installOpenProbe(transcriptSelector) {
    const probe = { current: undefined };
    const visibleScroller = () => [...document.querySelectorAll(transcriptSelector)]
        .find(element => element.clientHeight > 0 && element.getClientRects().length > 0);
    const describe = node => {
        const element = node instanceof Element ? node : node?.parentElement;
        return element ? `${element.tagName.toLowerCase()}.${String(element.className?.baseVal ?? element.className).split(' ').slice(0, 2).join('.')}` : 'gone';
    };
    let mutated = false;
    let mutationNote;
    const observer = new MutationObserver(records => {
        if (!probe.current) {
            return;
        }
        const scroller = visibleScroller();
        const record = records.find(candidate => scroller?.contains(candidate.target));
        if (record) {
            mutated = true;
            mutationNote = `${record.type}${record.attributeName ? `:${record.attributeName}` : ''} ${describe(record.target)}`;
        }
    });
    const start = () => observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'open', 'hidden', 'style'] });
    if (document.documentElement) { start(); } else { document.addEventListener('DOMContentLoaded', start); }
    const contentTops = (scroller, prefix) => {
        const box = scroller.getBoundingClientRect();
        const tops = new Map();
        for (const row of scroller.querySelectorAll(`[data-transcript-message-id^="${prefix}"]`)) {
            const rect = row.getBoundingClientRect();
            if (rect.height > 0 && rect.bottom > box.top && rect.top < box.bottom) {
                tops.set(row.dataset.transcriptMessageId, rect.top);
            }
        }
        return tops;
    };
    const frame = now => {
        const run = probe.current;
        if (run) {
            const scroller = visibleScroller();
            const tops = scroller ? contentTops(scroller, run.prefix) : new Map();
            if (run.contentReady && run.first === undefined) {
                // The frame after the one that found the rows: they have been laid out and painted by now.
                run.first = now - run.tapAt;
                run.firstFrame = true;
            }
            run.contentReady ||= tops.size > 0;
            const top = scroller?.scrollTop ?? 0;
            const height = scroller?.scrollHeight ?? 0;
            if (run.first !== undefined) {
                const changed = mutated || (run.lastTop !== undefined && Math.abs(top - run.lastTop) >= 1) || (run.lastHeight !== undefined && height !== run.lastHeight);
                if (!run.firstFrame) {
                    if (run.lastTop !== undefined && Math.abs(top - run.lastTop) >= 1) {
                        run.scrollCorrections.push({ at: Math.round(now - run.tapAt), from: Math.round(run.lastTop), to: Math.round(top) });
                    }
                    let moved = 0;
                    for (const [id, previous] of run.tops) {
                        const next = tops.get(id);
                        if (next !== undefined) {
                            moved = Math.max(moved, Math.abs(next - previous));
                        } else if (tops.size > 0) {
                            moved = Math.max(moved, scroller.clientHeight);
                        }
                    }
                    if (moved >= 1) {
                        run.moves.push({ at: Math.round(now - run.tapAt), px: Math.round(moved) });
                    }
                }
                if (changed) {
                    if (run.stable === undefined && run.lastChange !== undefined && now - run.lastChange >= 300) {
                        run.stable = run.lastChange - run.tapAt;
                    }
                    run.lastChange = now;
                    run.changes.push(`${Math.round(now - run.tapAt)} ${mutated ? mutationNote : 'geometry'} h=${height} top=${Math.round(top)}`);
                }
                run.lastTop = top;
                run.lastHeight = height;
                run.tops = tops;
                run.firstFrame = false;
                run.lastChange ??= now;
                run.quietMs = now - run.lastChange;
            }
            mutated = false;
        }
        requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
            if (probe.current && entry.startTime + entry.duration >= probe.current.tapAt) {
                probe.current.longTasks.push(Math.round(entry.duration));
            }
        }
    }).observe({ type: 'longtask' });
    new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
            const run = probe.current;
            if (run && entry.startTime >= run.tapAt) {
                run.shifts.push({
                    at: Math.round(entry.startTime - run.tapAt), value: entry.value, afterFirst: run.first !== undefined && entry.startTime - run.tapAt > run.first + 1,
                    sources: (entry.sources ?? []).slice(0, 3).map(source => `${describe(source.node)} ${Math.round(source.previousRect.top)}->${Math.round(source.currentRect.top)}`),
                });
            }
        }
    }).observe({ type: 'layout-shift' });
    probe.arm = prefix => {
        // The clock starts when the browser received the touch, not when a busy main thread delivers it.
        const run = { prefix, tapAt: performance.now(), longTasks: [], shifts: [], moves: [], scrollCorrections: [], changes: [], tops: new Map() };
        mutated = false;
        document.addEventListener('pointerdown', event => { run.tapAt = event.timeStamp; }, { capture: true, once: true });
        probe.current = run;
    };
    probe.disarm = () => {
        const run = probe.current;
        probe.current = undefined;
        if (!run) {
            return undefined;
        }
        const last = (run.lastChange ?? run.tapAt) - run.tapAt;
        return {
            first: run.first, stable: run.stable ?? last, settled: last, longTasks: run.longTasks, shifts: run.shifts, moves: run.moves,
            scrollCorrections: run.scrollCorrections, changes: run.changes.slice(-40), inView: [...run.tops.keys()],
        };
    };
    probe.rowTops = () => {
        const scroller = visibleScroller();
        return { top: scroller.scrollTop, rows: Object.fromEntries(contentTops(scroller, 'perf-')) };
    };
    /**
     * Samples what each frame painted during a fling: a task posted from a frame callback runs after that frame's layout.
     * `jumps` are frames whose rows moved apart from the finger (against the median of the frames around them),
     * `blanks` frames with an empty band, `swaps` rows that were rebuilt or changed height on screen.
     */
    probe.startFling = () => {
        const scroller = visibleScroller();
        const frames = [];
        const run = probe.fling = { frames, swaps: [], longTasks: [], on: true };
        const channel = new MessageChannel();
        const seen = new Map();
        channel.port1.onmessage = () => {
            const box = scroller.getBoundingClientRect();
            let covered = 0;
            for (const row of scroller.querySelectorAll('[data-transcript-message-id^="perf-"]')) {
                const rect = row.getBoundingClientRect();
                const visible = Math.min(rect.bottom, box.bottom) - Math.max(rect.top, box.top);
                if (rect.height === 0 || visible <= 0 || row.parentElement.closest('[data-transcript-message-id]')) {
                    continue;
                }
                const id = row.dataset.transcriptMessageId;
                covered += visible;
                const before = seen.get(id);
                if (before && before.frame === frames.length - 1 && (before.row !== row || Math.abs(before.height - rect.height) >= 2)) {
                    run.swaps.push(`${frames.length} ${id} ${before.row !== row ? 'rebuilt ' : ''}${Math.round(before.height)}->${Math.round(rect.height)}`);
                }
                seen.set(id, { row, height: rect.height, frame: frames.length });
            }
            // What the reader looks at: the element in the middle of the screen, followed into the next frame.
            const watched = run.watched;
            const step = watched?.element.isConnected ? watched.element.getBoundingClientRect().top - watched.top : undefined;
            if (watched && !watched.element.isConnected) {
                run.swaps.push(`${frames.length} removed ${describe(watched.element)}`);
            }
            const element = document.elementsFromPoint(box.left + box.width * 0.3, box.top + box.height * 0.4).find(candidate => scroller.contains(candidate) && candidate !== scroller);
            run.watched = element && { element, top: element.getBoundingClientRect().top };
            frames.push({ at: performance.now(), top: scroller.scrollTop, height: scroller.scrollHeight, blank: Math.round(box.height - covered), step });
        };
        const tick = () => {
            if (run.on) {
                channel.port2.postMessage(0);
                requestAnimationFrame(tick);
            }
        };
        requestAnimationFrame(tick);
    };
    probe.stopFling = () => {
        const { frames, swaps } = probe.fling;
        probe.fling.on = false;
        const steps = frames.slice(1).map(frame => frame.step);
        const jumps = [];
        steps.forEach((step, index) => {
            const around = steps.slice(Math.max(0, index - 3), index + 4).filter((value, at) => value !== undefined && at !== Math.min(3, index)).sort((a, b) => a - b);
            const usual = around[Math.floor(around.length / 2)] ?? 0;
            // A slow frame makes the finger's own step long, and then `scrollTop` moved as much: that is not a jump.
            // The list may hand a height correction to `scrollTop` in the same frame: the page then grew by that much.
            const scrolled = frames[index + 1].top - frames[index].top;
            const grown = frames[index + 1].height - frames[index].height;
            const byScroll = step * usual >= 0 && (Math.abs(step + scrolled) < 2 || Math.abs(step + scrolled - grown) < 2);
            if (step !== undefined && !byScroll && Math.abs(step - usual) > Math.max(60, Math.abs(usual) * 2)) {
                jumps.push({ frame: index + 1, px: Math.round(step - usual), step: Math.round(step), scrolled: Math.round(frames[index + 1].top - frames[index].top), height: frames[index + 1].height - frames[index].height });
            }
        });
        const gaps = frames.slice(1).map((frame, index) => frame.at - frames[index].at).sort((a, b) => a - b);
        const blanks = frames.map((frame, index) => ({ frame: index, px: frame.blank })).filter(entry => entry.px > 120);
        return { frames: frames.length, jumps, blanks, swaps, slowest: Math.round(gaps.at(-1) ?? 0), p95: Math.round(gaps[Math.floor(gaps.length * 0.95)] ?? 0),
            from: Math.round(frames[0].top), to: Math.round(frames.at(-1).top), steps: steps.map(step => step === undefined ? '-' : Math.round(step)).join(' ') };
    };
    probe.trackWrites = () => {
        probe.writes = 0;
        const scroller = visibleScroller();
        const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
        Object.defineProperty(scroller, 'scrollTop', {
            configurable: true,
            get() { return native.get.call(this); },
            set(value) { probe.writes++; native.set.call(this, value); },
        });
    };
    window.__qaapOpenPerf = probe;
}

function median(values) {
    const sorted = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
    return sorted.length ? sorted[Math.floor(sorted.length / 2)] : undefined;
}

/** Top self-time functions and inclusive time of named functions of a CPU profile, in ms. */
function summarizeProfile(profile, limit = 30) {
    const byId = new Map(profile.nodes.map(node => [node.id, node]));
    const parents = new Map();
    for (const node of profile.nodes) {
        for (const child of node.children ?? []) {
            parents.set(child, node.id);
        }
    }
    const self = new Map();
    const inclusive = new Map();
    profile.samples.forEach((id, index) => {
        const ms = (profile.timeDeltas?.[index] ?? 0) / 1000;
        const own = byId.get(id).callFrame;
        const key = `${own.functionName || '(anonymous)'} ${own.url.replace(/^.*\//, '')}:${own.lineNumber + 1}`;
        self.set(key, (self.get(key) ?? 0) + ms);
        const seen = new Set();
        for (let current = id; current !== undefined; current = parents.get(current)) {
            const name = byId.get(current).callFrame.functionName;
            if (name && !seen.has(name)) {
                seen.add(name);
                inclusive.set(name, (inclusive.get(name) ?? 0) + ms);
            }
        }
    });
    const top = map => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([key, ms]) => `${ms.toFixed(0).padStart(6)}ms ${key}`);
    return { self: top(self), inclusive: [...inclusive.entries()].sort((a, b) => b[1] - a[1]).slice(0, 70).map(([key, ms]) => `${ms.toFixed(0).padStart(6)}ms ${key}`) };
}

async function startBackend(options, work) {
    const home = join(work, 'home');
    const bin = join(work, 'bin');
    const repo = join(work, 'repo');
    for (const dir of [home, bin, repo, join(home, '.qaap/agent-conversations')]) {
        mkdirSync(dir, { recursive: true });
    }
    for (const cli of ['claude', 'openclaude']) {
        writeFileSync(join(bin, cli), '#!/usr/bin/env bash\nexit 0\n');
        chmodSync(join(bin, cli), 0o755);
    }
    // node alone, not its directory: global npm CLIs (gemini, codex…) live next to it.
    symlinkSync(process.execPath, join(bin, 'node'));
    writeFileSync(join(repo, 'README.md'), '# open perf\n');
    const git = (...args) => execFileSync('git', ['-c', 'user.email=e2e@qaap.local', '-c', 'user.name=e2e', ...args], { cwd: repo });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'init');
    const now = Date.now() - 60_000;
    const conversations = [...Object.values(CASES), ...FILLERS].map((spec, index) => createConversation(spec, repo, now, index));
    writeFileSync(join(home, '.qaap/agent-conversations/index.json'), JSON.stringify(conversations));

    const base = `http://127.0.0.1:${options.port}`;
    if (await fetch(`${base}/`).then(() => true, () => false)) {
        throw new Error(`port ${options.port} is already serving: pick a free --port`);
    }
    const logPath = join(work, 'backend.log');
    const out = openSync(logPath, 'a');
    const backend = spawn(process.execPath, [BACKEND, '--port', String(options.port), '--hostname', '127.0.0.1'], {
        cwd: join(ROOT, 'examples/browser'), detached: true, stdio: ['ignore', out, out],
        env: {
            ...process.env, HOME: home, PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
            QAAP_SKIP_AUTH: 'true', QAAP_CLOUD_MODE: 'local', QAAP_AGENT_AUTO_CONTINUE: '0', QAAP_TASK_PR: '0',
        },
    });
    const stop = () => {
        try {
            process.kill(-backend.pid, 'SIGKILL');
        } catch {
            // Already gone.
        }
    };
    try {
        await waitFor('the backend', 120_000, async () => (await fetch(`${base}/`)).status < 500);
    } catch (error) {
        stop();
        console.error(readFileSync(logPath, 'utf8').split('\n').slice(-30).join('\n'));
        throw error;
    }
    return { base, repo, stop };
}

async function openList(page, title) {
    const row = page.locator('.theia-mobile-projects-task-item').filter({ hasText: title }).first();
    if (!await page.locator('.theia-mobile-work-hub-sessions-sidebar-list').first().isVisible().catch(() => false)) {
        await page.locator('.theia-mobile-projects-sessions-menu:visible').first().tap();
    }
    // Before the first open the list shows projects; afterwards it stays inside the project.
    const project = page.locator('.theia-mobile-work-hub-sessions-sidebar-project-row').first();
    await row.or(project).first().waitFor({ state: 'visible', timeout: 20_000 });
    const collapsed = page.locator('.theia-mobile-work-hub-sessions-sidebar-project-group.theia-mod-collapsed .theia-mobile-work-hub-sessions-sidebar-project-row').first();
    if (await collapsed.isVisible()) {
        await collapsed.tap();
    }
    await row.waitFor({ state: 'visible', timeout: 20_000 });
    return row;
}

async function measureOpen(page, traffic, row, prefix, timeoutMs = 60_000) {
    traffic.reset();
    await page.evaluate(id => window.__qaapOpenPerf.arm(id), prefix);
    await row.tap();
    await waitFor(`${prefix} to settle`, timeoutMs, async () => traffic.pending() === 0
        && await page.evaluate(() => (window.__qaapOpenPerf.current?.quietMs ?? 0) >= 1500));
    const run = await page.evaluate(() => window.__qaapOpenPerf.disarm());
    return { ...run, ...traffic.totals(prefix) };
}

/** The named functions behind a request, innermost first (async parents included). */
function initiatorOf(event) {
    const names = [];
    for (let stack = event.initiator?.stack; stack; stack = stack.parent) {
        names.push(...stack.callFrames.map(frame => frame.functionName).filter(Boolean));
    }
    return names.slice(0, 7).join(' < ');
}

/** Conversation responses since the last reset, as sent over the wire. */
function trackConversationTraffic(cdp) {
    const open = new Map();
    let list = [];
    cdp.on('Network.requestWillBeSent', event => {
        if (/\/agent-conversations\/perf-/.test(event.request.url)) {
            const entry = { url: event.request.url.replace(/^.*agent-conversations\//, ''), start: event.timestamp, bytes: 0, by: initiatorOf(event) };
            open.set(event.requestId, entry);
            list.push(entry);
        }
    });
    const done = event => {
        const entry = open.get(event.requestId);
        if (entry) {
            open.delete(event.requestId);
            entry.bytes = event.encodedDataLength ?? 0;
            entry.ms = Math.round((event.timestamp - entry.start) * 1000);
        }
    };
    cdp.on('Network.loadingFinished', done);
    cdp.on('Network.loadingFailed', done);
    return {
        reset: () => { list = []; },
        pending: () => open.size,
        totals: id => ({ ownBytes: list.filter(entry => entry.url.startsWith(id)).reduce((sum, entry) => sum + entry.bytes, 0), bytes: list.reduce((sum, entry) => sum + entry.bytes, 0), requests: list.map(entry => `${entry.url} ${entry.bytes}B ${entry.ms}ms by ${entry.by}`) }),
    };
}

async function runOnce(options, chromium, server, run) {
    const browser = await chromium.launch(process.env.QAAP_PERF_CHROMIUM ? { executablePath: process.env.QAAP_PERF_CHROMIUM } : {});
    const results = [];
    try {
        const context = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
        const page = await context.newPage();
        await page.addInitScript(installOpenProbe, TRANSCRIPT);
        // iOS Safari has no scroll anchoring: without this Chromium hides content growing above the reader.
        await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
            const style = document.createElement('style');
            style.textContent = '* { overflow-anchor: none !important; }';
            document.head.append(style);
        }));
        const cdp = await context.newCDPSession(page);
        await cdp.send('Network.enable');
        const traffic = trackConversationTraffic(cdp);
        let blocked = true;
        await page.route(/\/agent-conversations\/perf-/, route => blocked ? route.abort() : route.continue());
        const throttle = async on => {
            await cdp.send('Network.emulateNetworkConditions', on ? NETWORK_4G : NETWORK_OFF);
            await cdp.send('Emulation.setCPUThrottlingRate', { rate: on ? options.cpu : 1 });
        };
        const boot = async () => {
            await throttle(false);
            await page.goto('about:blank');
            await page.goto(`${server.base}/#${server.repo}`, { waitUntil: 'domcontentloaded' });
            await page.locator('.theia-mobile-projects:visible .theia-mobile-projects-sticky-composer-input').first().waitFor({ state: 'visible', timeout: 90_000 });
            await sleep(2500);
        };
        const profiled = async (name, body) => {
            if (!options.profile) {
                return body();
            }
            await cdp.send('Profiler.enable');
            await cdp.send('Profiler.setSamplingInterval', { interval: 500 });
            await cdp.send('Profiler.start');
            const value = await body();
            const { profile } = await cdp.send('Profiler.stop');
            mkdirSync(options.profile, { recursive: true });
            writeFileSync(join(options.profile, `${name}-${run}.cpuprofile`), JSON.stringify(profile));
            const summary = summarizeProfile(profile);
            writeFileSync(join(options.profile, `${name}-${run}.txt`), `SELF\n${summary.self.join('\n')}\n\nINCLUSIVE\n${summary.inclusive.join('\n')}\n`);
            return value;
        };
        const record = async (mode, key, row) => {
            const measured = await profiled(`${mode}-${key}`, () => measureOpen(page, traffic, row, CASES[key].id));
            const afterFirst = measured.shifts.filter(shift => shift.afterFirst);
            results.push({
                run, mode, case: key, first: Math.round(measured.first), stable: Math.round(measured.stable), settled: Math.round(measured.settled),
                longTaskMs: measured.longTasks.reduce((sum, value) => sum + value, 0), longTaskMax: Math.max(0, ...measured.longTasks),
                bytes: measured.bytes, ownBytes: measured.ownBytes,
                cls: Number(measured.shifts.reduce((sum, shift) => sum + shift.value, 0).toFixed(4)),
                clsAfterFirst: Number(afterFirst.reduce((sum, shift) => sum + shift.value, 0).toFixed(4)),
                moves: measured.moves.length, movedPx: measured.moves.reduce((sum, move) => sum + move.px, 0), scrollCorrections: measured.scrollCorrections.length,
                inView: measured.inView.map(id => id.replace(/^.*-/, '')).join(','),
                detail: { requests: measured.requests, moves: measured.moves, shifts: measured.shifts, scrollCorrections: measured.scrollCorrections, changes: measured.changes },
            });
            const last = results.at(-1);
            console.log(`run ${run} ${mode.padEnd(4)} ${key}  first ${last.first}  stable ${last.stable}  settled ${last.settled}  long ${last.longTaskMs}/${last.longTaskMax}  `
                + `bytes ${last.bytes}  cls ${last.cls} (after first ${last.clsAfterFirst})  moves ${last.moves}/${last.movedPx}px  scroll ${last.scrollCorrections}  in view ${last.inView}`);
            if (options.verbose) {
                console.log(JSON.stringify(last.detail, undefined, 1));
            }
            if (options.shots) {
                mkdirSync(options.shots, { recursive: true });
                await page.screenshot({ path: join(options.shots, `${mode}-${key}-${run}.png`) });
            }
        };
        const readUp = async () => {
            const box = await page.locator(`${TRANSCRIPT}:visible`).first().boundingBox();
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.evaluate(() => window.__qaapOpenPerf.trackWrites());
            const offs = [];
            for (let step = 0; step < 30; step++) {
                const before = await page.evaluate(() => window.__qaapOpenPerf.rowTops());
                await page.mouse.wheel(0, -200);
                await sleep(160);
                const after = await page.evaluate(() => window.__qaapOpenPerf.rowTops());
                const shared = after.top > 0 ? Object.keys(before.rows).filter(id => id in after.rows) : [];
                if (shared.length) {
                    offs.push(Math.round(Math.max(...shared.map(id => Math.abs(after.rows[id] - before.rows[id] - 200)))));
                }
            }
            return { offs, writes: await page.evaluate(() => window.__qaapOpenPerf.writes) };
        };
        for (const key of options.cases) {
            for (const mode of ['cold', 'busy'].filter(candidate => options.modes.includes(candidate))) {
                blocked = mode === 'cold';
                await boot();
                if (mode === 'busy') {
                    await throttle(true);
                }
                const row = await openList(page, CASES[key].title);
                if (mode === 'cold') {
                    // Let the drawer settle with its prefetches refused, then measure an open that starts from nothing.
                    await sleep(1200);
                    blocked = false;
                    await throttle(true);
                } else {
                    await sleep(400);
                }
                await record(mode, key, row);
                if (mode === 'cold') {
                    const { offs, writes } = await readUp();
                    const last = results.at(-1);
                    Object.assign(last, { readUpOffPx: offs.reduce((sum, value) => sum + value, 0), readUpMaxPx: Math.max(0, ...offs), readUpWrites: writes });
                    console.log(`run ${run} read up ${key}  off ${last.readUpOffPx}px, worst step ${last.readUpMaxPx}px, scroll writes ${writes}`);
                }
            }
        }
        if (options.modes.includes('fling')) {
            blocked = false;
            for (const key of options.cases) {
                await boot();
                await (await openList(page, CASES[key].title)).tap();
                await sleep(2500);
                // A long trace is folded behind its summary row once the task has ended: read it unfolded.
                const folded = page.locator(`${TRANSCRIPT}:visible`).getByText('Processed in').first();
                if (key === 'd' && await folded.isVisible().catch(() => false)) {
                    await folded.tap();
                    await sleep(1500);
                }
                if (options.shots) {
                    mkdirSync(options.shots, { recursive: true });
                    await page.screenshot({ path: join(options.shots, `fling-${key}-${run}.png`) });
                }
                await throttle(true);
                const box = await page.locator(`${TRANSCRIPT}:visible`).first().boundingBox();
                for (const [direction, distance] of key === 'd' ? [['down', -450], ['up', 450]] : [['up', 450], ['down', -450]]) {
                    await page.evaluate(() => window.__qaapOpenPerf.startFling());
                    for (let swipe = 0; swipe < options.swipes; swipe++) {
                        await cdp.send('Input.synthesizeScrollGesture', { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height * (distance > 0 ? 0.15 : 0.7)),
                            yDistance: distance, speed: 2600, preventFling: false, gestureSourceType: 'touch' });
                        await sleep(120);
                    }
                    await sleep(500);
                    const fling = await page.evaluate(() => window.__qaapOpenPerf.stopFling());
                    results.push({ run, mode: `fling-${direction}`, case: key, flingJumps: fling.jumps.length, flingJumpPx: Math.max(0, ...fling.jumps.map(jump => Math.abs(jump.px))),
                        flingBlanks: fling.blanks.length, flingBlankPx: Math.max(0, ...fling.blanks.map(blank => blank.px)), flingSwaps: fling.swaps.length, flingSlowest: fling.slowest, detail: fling });
                    console.log(`run ${run} fling ${direction} ${key}  frames ${fling.frames}  ${fling.from}->${fling.to}  jumps ${fling.jumps.length} (${results.at(-1).flingJumpPx}px)  `
                        + `blank ${fling.blanks.length} (${results.at(-1).flingBlankPx}px)  swaps ${fling.swaps.length}  frame p95/max ${fling.p95}/${fling.slowest}ms`);
                    if (options.verbose) {
                        console.log(JSON.stringify(fling));
                    }
                }
            }
        }
        if (options.modes.includes('warm')) {
            blocked = false;
            await boot();
            // First visit of every case, then back to each one: its document and rows are in memory.
            const visit = async key => (await openList(page, CASES[key].title)).tap();
            for (const key of ['a', 'b', 'c']) {
                await visit(key);
                await sleep(1500);
            }
            await throttle(true);
            for (const key of options.cases) {
                const other = key === 'c' ? 'a' : 'c';
                await visit(other);
                await sleep(3500);
                const row = await openList(page, CASES[key].title);
                await sleep(1200);
                await record('warm', key, row);
            }
        }
    } catch (error) {
        if (options.shots) {
            mkdirSync(options.shots, { recursive: true });
            await browser.contexts()[0]?.pages()[0]?.screenshot({ path: join(options.shots, `failure-${run}.png`) }).catch(() => undefined);
        }
        throw error;
    } finally {
        await browser.close().catch(() => undefined);
    }
    return results;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (!existsSync(BACKEND)) {
        throw new Error(`${BACKEND} not found: run npm run build:browser first`);
    }
    const { chromium } = createRequire(join(ROOT, 'package.json'))('playwright');
    const work = mkdtempSync(join(tmpdir(), 'qaap-open-perf-'));
    const results = [];
    let server;
    try {
        server = await startBackend(options, work);
        for (let run = 1; run <= options.runs; run++) {
            results.push(...await runOnce(options, chromium, server, run));
        }
    } finally {
        server?.stop();
        rmSync(work, { recursive: true, force: true });
    }
    const fields = ['first', 'stable', 'settled', 'longTaskMs', 'longTaskMax', 'ownBytes', 'bytes', 'cls', 'clsAfterFirst', 'moves', 'movedPx', 'scrollCorrections', 'readUpOffPx', 'readUpMaxPx', 'readUpWrites',
        'flingJumps', 'flingJumpPx', 'flingBlanks', 'flingBlankPx', 'flingSwaps', 'flingSlowest'];
    const summary = [];
    for (const mode of options.modes.flatMap(name => name === 'fling' ? ['fling-up', 'fling-down'] : [name])) {
        for (const key of options.cases) {
            const rows = results.filter(result => result.mode === mode && result.case === key);
            if (rows.length) {
                summary.push({ mode, case: key, runs: rows.length, ...Object.fromEntries(fields.map(field => [field, median(rows.map(row => row[field]))])) });
            }
        }
    }
    console.table(summary);
    if (options.out) {
        writeFileSync(options.out, `${JSON.stringify({ summary, results }, undefined, 2)}\n`);
        console.log(`wrote ${options.out}`);
    }
}

main().catch(error => {
    console.error(`FAIL  ${error?.stack ?? error}`);
    process.exitCode = 1;
});
