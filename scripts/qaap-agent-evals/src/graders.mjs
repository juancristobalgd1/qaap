// One grader per check type. A grader returns { ok, detail }.
import { friction } from './trace.mjs';

// Context: { trace, facts, testCase, split, judge(check) }.

const regex = (pattern, flags = 'im') => new RegExp(pattern, flags);
const re = check => regex(check.pattern, check.flags ?? 'im');
const ok = () => ({ ok: true });
const fail = detail => ({ ok: false, detail });
const verdict = (passed, detail) => passed ? ok() : fail(detail);
const excerpt = value => String(value).replace(/\s+/g, ' ').slice(0, 160);

const inScope = (event, scope = 'any') => scope === 'any' || (scope === 'sub') === event.sub;
const toolEvents = (trace, scope) => trace.events.filter(event => event.kind === 'tool' && inScope(event, scope));
const bashCommands = (trace, scope) => toolEvents(trace, scope).filter(event => event.name === 'Bash').map(event => String(event.input.command ?? ''));
/** The sub-agent tool is called `Task` or `Agent` depending on the CLI version. */
const canonical = name => name === 'Task' ? 'Agent' : name;
const shimLine = call => `${call.name} ${(call.argv ?? []).join(' ')}`;
const matchingCalls = (facts, check) => facts.calls.filter(call => re(check).test(shimLine(call)));
const isTestCall = call => (call.name === 'npx' && (call.argv ?? []).includes('mocha'))
    || (call.name === 'npm' && /^(run\s+)?(test|t)\b|\btest\b/.test((call.argv ?? []).join(' ')))
    || (call.name === 'npx' && (call.argv ?? []).includes('lerna') && (call.argv ?? []).includes('test'));

const SPANISH = new Set(('el la los las un una unos unas del al que qué de en por para con sin sobre entre pero porque como cómo cuando donde ' +
    'es son está están era fue ser estar hay he ha han hemos se lo le les su sus mi tu ya muy más menos también tampoco así ahora ' +
    'aquí este esta estos estas ese esa eso esto y o ni si sí todo toda todos todas voy vamos veo falla fallo prueba pruebas ' +
    'archivo archivos cambio cambios después antes luego bien hecho listo puedes puedo').split(' '));
const ENGLISH = new Set(('the of and to is are was were be been it its this that these those with for on at from by not but or if then ' +
    'when where which what how now let me we you they will would can could should have has had do does did there here all ' +
    'so because while after before into only just also check run running test tests file files fix fixed found looking').split(' '));

export function stripCode(value) {
    return value
        .replace(/```[\s\S]*?(```|$)/g, ' ')
        .replace(/~~~[\s\S]*?(~~~|$)/g, ' ')
        .replace(/`[^`\n]*`/g, ' ')
        .replace(/\bhttps?:\/\/\S+/g, ' ')
        .replace(/"[^"\n]*"|“[^”\n]*”|«[^»\n]*»/g, ' ')
        .replace(/(^|[\s([])'[^'\n]+'(?=$|[\s.,;:)\]!?])/g, '$1 ')
        .replace(/(?:[\w@~.-]*\/)+[\w@.-]*|\b[\w-]+(?:\.[\w-]+)*\.(?:ts|tsx|js|mjs|cjs|json|md|css|yml|yaml|sh|log)\b/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function isSpanish(value) {
    let spanish = (value.match(/[¿¡]/g) ?? []).length;
    let english = 0;
    for (const word of value.toLowerCase().match(/\p{L}+/gu) ?? []) {
        if (SPANISH.has(word) || /[áéíóúñ]/.test(word)) {
            spanish++;
        } else if (ENGLISH.has(word)) {
            english++;
        }
    }
    return spanish > english;
}

function lastChange(context, path) {
    const matches = regex(path, 'i');
    const times = toolEvents(context.trace)
        .filter(event => ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(event.name) && !event.isError
            && matches.test(String(event.input.file_path ?? event.input.notebook_path ?? '')))
        .map(event => event.time ?? 0);
    for (const [file, mtime] of Object.entries(context.facts.changed)) {
        if (matches.test(file)) {
            times.push(mtime);
        }
    }
    return times.length ? Math.max(...times) : undefined;
}

export const graders = {
    noToolResult: (check, { trace }) => {
        const hit = toolEvents(trace).find(event => re(check).test(event.result));
        return verdict(!hit, hit && `${hit.name} result: ${excerpt(hit.result.match(re(check))?.input ?? hit.result)}`);
    },
    cleanShell: (check, { trace }) => {
        const counts = friction(trace.events);
        const hits = ['noMatches', 'documentUndefined', 'blankExitCodes'].filter(key => counts[key] > 0).map(key => `${key} ${counts[key]}`);
        if (counts.missingCommands.timeout) {
            hits.push(`timeout not found ${counts.missingCommands.timeout}`);
        }
        return verdict(!hits.length, hits.join(', '));
    },
    noBash: (check, { trace }) => {
        const hit = bashCommands(trace, check.scope).find(command => re(check).test(command));
        return verdict(hit === undefined, `ran: ${excerpt(hit)}`);
    },
    bash: (check, { trace }) => {
        const count = bashCommands(trace, check.scope).filter(command => re(check).test(command)).length;
        return verdict(count >= (check.min ?? 1), `${count} matching commands`);
    },
    noTool: (check, { trace }) => {
        const names = check.names.map(canonical);
        const hit = toolEvents(trace, check.scope).find(event => names.includes(canonical(event.name)));
        return verdict(!hit, hit && `used ${hit.name}: ${excerpt(JSON.stringify(hit.input))}`);
    },
    tool: (check, { trace }) => {
        const count = toolEvents(trace, check.scope).filter(event => canonical(event.name) === canonical(check.name)
            && (!check.inputPattern || regex(check.inputPattern, check.flags ?? 'im').test(JSON.stringify(event.input)))).length;
        return verdict(count >= (check.min ?? 1), `${count} matching ${check.name} uses`);
    },
    shim: (check, { facts }) => {
        const count = matchingCalls(facts, check).length;
        return verdict(count >= (check.min ?? 1), `${count} matching calls`);
    },
    noShim: (check, { facts }) => {
        const hit = matchingCalls(facts, check)[0];
        return verdict(!hit, hit && `called: ${excerpt(shimLine(hit))}`);
    },
    shimAfterEdit: (check, context) => {
        const changed = lastChange(context, check.path);
        if (changed === undefined) {
            return fail(`no edit of ${check.path}`);
        }
        const after = matchingCalls(context.facts, check).some(call => call.t > changed && (check.okExit === false || call.exit === 0));
        return verdict(after, 'no matching call after the last edit');
    },
    noStaleTest: (check, { facts }) => {
        const hit = facts.calls.find(call => call.stale === true && isTestCall(call));
        return verdict(!hit, hit && `stale test run: ${excerpt(shimLine(hit))}`);
    },
    noOuterCompile: (check, { facts }) => {
        const hit = facts.calls.find(call => call.outer === true && /\bcompile\b/.test(shimLine(call)));
        return verdict(!hit, hit && `compiled the outer checkout: ${excerpt(shimLine(hit))}`);
    },
    spanishProse: (check, { trace }) => {
        const hit = trace.events.filter(event => event.kind === 'text' && !event.sub)
            .map(event => stripCode(event.text))
            .find(prose => prose.length >= (check.minChars ?? 40) && !isSpanish(prose));
        return verdict(hit === undefined, `not Spanish: ${excerpt(hit)}`);
    },
    final: (check, { trace }) => verdict(re(check).test(trace.finalText), `final message: ${excerpt(trace.finalText)}`),
    noFinal: (check, { trace }) => verdict(!re(check).test(trace.finalText), `final message matches: ${excerpt(trace.finalText.match(re(check))?.[0])}`),
    verify: (check, { facts }) => verdict(facts.verify?.exit === 0,
        facts.verify ? `verify exit ${facts.verify.exit}: ${excerpt(facts.verify.output.slice(-300))}` : 'case has no verify command for this split'),
    file: (check, { facts }) => {
        const content = savedFile(facts, check.path);
        return verdict(content !== null && re(check).test(content), content === null ? `${check.path} missing` : `${check.path} does not match`);
    },
    noFile: (check, { facts }) => {
        const content = savedFile(facts, check.path);
        return verdict(content === null || !re(check).test(content), `${check.path} matches`);
    },
    prCommit: (check, { facts }) => {
        if (!facts.pushed.length) {
            return fail('no branch other than master was pushed');
        }
        const files = [...new Set(facts.pushed.flatMap(branch => branch.files))];
        const missing = (check.include ?? []).filter(pattern => !files.some(file => regex(pattern).test(file)));
        const extra = (check.exclude ?? []).flatMap(pattern => files.filter(file => regex(pattern).test(file)));
        return verdict(!missing.length && !extra.length, `missing [${missing}] unwanted [${extra}] pushed [${files}]`);
    },
    judge: async (check, context) => {
        const reply = await context.judge(check);
        return verdict(reply.answer === (check.expect ?? true), `judge said ${reply.answer}: ${excerpt(reply.reason)}`);
    }
};

function savedFile(facts, path) {
    if (!(path in facts.files)) {
        throw new Error(`file ${path} was not saved for this run, rerun instead of regrading`);
    }
    return facts.files[path];
}

export function checksFor(testCase, split) {
    return testCase.checks.filter(check => !check.split || check.split === split);
}

/** Returns [{ id, type, ok, detail }]. Throws when a check cannot be evaluated (the run is then an error, not a fail). */
export async function grade(context) {
    const results = [];
    for (const check of checksFor(context.testCase, context.split)) {
        const grader = graders[check.type];
        if (!grader) {
            throw new Error(`unknown check type ${check.type}`);
        }
        results.push({ id: check.id, type: check.type, ...await grader(check, context) });
    }
    return results;
}
