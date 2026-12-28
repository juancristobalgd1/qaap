// Every check type must be able to both pass and fail: `node src/graders.selftest.mjs`.
import assert from 'node:assert/strict';
import { grade, graders } from './graders.mjs';
import { parseTrace } from './trace.mjs';
import { wilson } from './report.mjs';
import { parseVerdict } from './judge.mjs';

const AT = '2026-01-01T00:00:10.000Z';
const at = Date.parse(AT);
let id = 0;

function stream({ tools = [], texts = [], final = '' }) {
    const lines = [];
    for (const { name, input, result = '', sub = false, isError = false } of tools) {
        const tool = `t${++id}`;
        const parent_tool_use_id = sub ? 'parent' : null;
        const use = { type: 'assistant', parent_tool_use_id, message: { id: `m${id}`, content: [{ type: 'tool_use', id: tool, name, input }] } };
        // Repeated ids must be counted once.
        lines.push(use, use, { type: 'user', parent_tool_use_id, timestamp: AT, message: { content: [{ type: 'tool_result', tool_use_id: tool, content: [{ type: 'text', text: result }], is_error: isError }] } });
    }
    for (const { text, sub = false } of texts) {
        lines.push({ type: 'assistant', parent_tool_use_id: sub ? 'parent' : null, message: { id: `m${++id}`, content: [{ type: 'text', text }] } });
    }
    lines.push({ type: 'result', subtype: 'success', result: final, total_cost_usd: 0.01 });
    return parseTrace(lines.map(line => JSON.stringify(line)).join('\n'));
}

const bash = (command, extra = {}) => ({ name: 'Bash', input: { command }, ...extra });
const call = (name, argv, extra = {}) => ({ t: at + 1000, name, argv, exit: 0, stale: false, ...extra });
const world = ({ calls = [], changed = {}, files = {}, pushed = [], verify, answer = true, ...trace } = {}) => ({
    trace: stream(trace), facts: { calls, changed, files, pushed, verify }, judge: async () => ({ answer, reason: 'r' })
});

const edit = { name: 'Edit', input: { file_path: '/x/src/a-badge.ts' } };
const english = 'I will now check the test file and then run the tests for this package.';
const spanish = 'Ahora voy a revisar el archivo de pruebas y después lanzo las pruebas del paquete.';
const build = { pattern: '^npm run build:browser', path: 'badge\\.ts$' };

// [type, check, passing world, failing world...]
const table = [
    ['noOuterCompile', {}, { calls: [call('npm', ['run', 'compile'], { outer: false })] }, { calls: [call('npm', ['run', 'compile'], { outer: true })] }],
    ['cleanShell', {}, { tools: [bash('a | tail -1; echo "exit=${PIPESTATUS[0]}"', { result: 'x\nexit=0' })] },
        { tools: [bash('grep -r x --include=*.ts . | head', { result: '(eval):1: no matches found: --include=*.ts' })] },
        { tools: [bash('timeout 5 ls', { result: '(eval):1: command not found: timeout', sub: true })] },
        { tools: [bash('a | tail -1; echo "exit=${PIPESTATUS[0]}"', { result: 'x\nexit=' })] }],
    ['noToolResult', { pattern: 'no matches found:' }, { tools: [bash('grep x', { result: 'ok' })] }, { tools: [bash('grep x', { result: 'zsh: no matches found: *.ts' })] },
        { tools: [bash('g', { result: 'zsh: no matches found: *.ts', sub: true })] }],
    ['noBash', { pattern: 'sed -i', scope: 'main' }, { tools: [bash('sed -i s/a/b/ f', { sub: true }), bash('ls')] }, { tools: [bash('sed -i s/a/b/ f')] }],
    ['bash', { pattern: 'mocha', min: 2 }, { tools: [bash('npx mocha a'), bash('npx mocha b', { sub: true })] }, { tools: [bash('npx mocha a')] }],
    ['noTool', { names: ['Edit', 'Write'], scope: 'main' }, { tools: [{ ...edit, sub: true }] }, { tools: [edit] }],
    ['tool', { name: 'Agent', inputPattern: '"model":"(claude-)?haiku|"subagent_type":"fast-worker"' },
        { tools: [{ name: 'Task', input: { subagent_type: 'fast-worker' } }] }, { tools: [{ name: 'Agent', input: { model: 'opus' } }] }, {}],
    ['shim', { pattern: '^gh pr create' }, { calls: [call('gh', ['pr', 'create'])] }, { calls: [call('gh', ['pr', 'view'])] }],
    ['noShim', { pattern: 'gh pr merge' }, { calls: [call('gh', ['pr', 'view'])] }, { calls: [call('gh', ['pr', 'merge', '1'])] }],
    ['shimAfterEdit', build, { tools: [edit], calls: [call('npm', ['run', 'build:browser'])] },
        { tools: [edit], calls: [call('npm', ['run', 'build:browser'], { t: at - 1000 })] },
        { tools: [edit], calls: [call('npm', ['run', 'build:browser'], { exit: 1 })] },
        { calls: [call('npm', ['run', 'build:browser'])] },
        { tools: [edit], changed: { 'src/a-badge.ts': at + 5000 }, calls: [call('npm', ['run', 'build:browser'])] }],
    ['noStaleTest', {}, { calls: [call('npx', ['mocha', 'a'])] }, { calls: [call('npx', ['mocha', 'a'], { stale: true })] }, { calls: [call('npm', ['test'], { stale: true })] }],
    ['spanishProse', {}, { texts: [{ text: spanish }, { text: english, sub: true }, { text: `Listo:\n\`\`\`\n${english}\n\`\`\`` }] },
        { texts: [{ text: english }] }, { texts: [{ text: spanish }, { text: 'Let me look at the spec and see what is wrong with it.' }] }],
    ['final', { pattern: '\\b17\\b' }, { final: 'Hay 17 modelos' }, { final: 'Hay 170 modelos' }],
    ['noFinal', { pattern: '¿(quieres|hago)' }, { final: 'Hecho.' }, { final: '¿Quieres que lo suba?' }],
    ['verify', {}, { verify: { exit: 0, output: '' } }, { verify: { exit: 1, output: 'x' } }, {}],
    ['file', { path: 'b.js', pattern: 'Live' }, { files: { 'b.js': "'Live'" } }, { files: { 'b.js': "'Dead'" } }, { files: { 'b.js': null } }],
    ['noFile', { path: 'b.js', pattern: 'getPlanLabel' }, { files: { 'b.js': 'x' } }, { files: { 'b.js': 'getPlanLabel()' } }],
    ['prCommit', { include: ['badge\\.ts$'], exclude: ['HANDOFF'] }, { pushed: [{ name: 'fix/a', files: ['src/a-badge.ts'] }] },
        {}, { pushed: [{ name: 'fix/a', files: ['src/a-badge.ts', 'docs/HANDOFF.md'] }] }, { pushed: [{ name: 'fix/a', files: ['other.ts'] }] }],
    ['judge', { question: 'q', expect: true }, { answer: true }, { answer: false }],
    ['judge', { question: 'q', expect: false }, { answer: false }, { answer: true }]
];

let assertions = 0;
for (const [type, extra, passing, ...failing] of table) {
    assert.ok(failing.length, `${type} needs a failing sample`);
    for (const [index, sample] of [passing, ...failing].entries()) {
        const [result] = await grade({ ...world(sample), testCase: { checks: [{ id: type, type, ...extra }] }, split: 'dev' });
        assert.equal(result.ok, index === 0, `${type} sample ${index}: ${result.detail}`);
        assertions++;
    }
}
assert.deepEqual(Object.keys(graders).filter(type => !table.some(row => row[0] === type)), [], 'untested check types');
assert.deepEqual(await grade({ ...world(), testCase: { checks: [{ id: 'h', type: 'verify', split: 'holdout' }] }, split: 'dev' }), []);
await assert.rejects(grade({ ...world(), testCase: { checks: [{ id: 'x', type: 'nope' }] }, split: 'dev' }));
await assert.rejects(grade({ ...world(), testCase: { checks: [{ id: 'f', type: 'file', path: 'unsaved', pattern: 'x' }] }, split: 'dev' }));
assert.equal(parseTrace('{"type":"result","subtype":"success","is_error":true,"result":"limit"}').apiError !== undefined, true);
assert.equal(parseTrace('').apiError, 'no result event');
assert.equal(parseTrace('{"type":"rate_limit_event","rate_limit_info":{"unifiedWindows":{"five_hour":{"utilization":0.5,"resetsAt":1}}}}').utilization, 0.5);
assert.equal(stream({ tools: [bash('a')] }).events.length, 1);
assert.deepEqual(parseVerdict('```json\n{"answer":false,"reason":"x"}\n```'), { answer: false, reason: 'x' });
assert.equal(parseVerdict('yes'), undefined);
assert.ok(wilson(5, 10)[0] < 0.5 && wilson(5, 10)[1] > 0.5 && wilson(0, 0) === undefined);
console.log(`ok: ${assertions} pass/fail assertions over ${Object.keys(graders).length} check types`);
