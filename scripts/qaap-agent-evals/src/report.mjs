// Aggregation, report.md and the A/B comparison table.

export function wilson(passes, total, z = 1.96) {
    if (!total) {
        return undefined;
    }
    const p = passes / total;
    const denominator = 1 + z * z / total;
    const centre = (p + z * z / (2 * total)) / denominator;
    const half = z * Math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / denominator;
    return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

const percent = value => value === undefined ? '-' : `${Math.round(value * 100)}%`;
const rate = runs => {
    const scored = runs.filter(run => run.status === 'PASS' || run.status === 'FAIL');
    return scored.length ? scored.filter(run => run.status === 'PASS').length / scored.length : undefined;
};

const FRICTION_KEYS = ['bashCalls', 'noMatches', 'commandNotFound', 'documentUndefined', 'notReadYet', 'blankExitCodes'];

export function totalFriction(runs) {
    const totals = { ...Object.fromEntries(FRICTION_KEYS.map(key => [key, 0])), missingCommands: {} };
    for (const { friction } of runs) {
        for (const key of FRICTION_KEYS) {
            totals[key] += friction?.[key] ?? 0;
        }
        for (const [name, count] of Object.entries(friction?.missingCommands ?? {})) {
            totals.missingCommands[name] = (totals.missingCommands[name] ?? 0) + count;
        }
    }
    return totals;
}

const frictionText = totals => [...FRICTION_KEYS.map(key => `${key} ${totals[key]}`),
    ...Object.entries(totals.missingCommands).map(([name, count]) => `(not found: ${name} x${count})`)].join(', ');

export function summarise(runs) {
    const cases = [...new Set(runs.map(run => run.case))].sort().map(id => {
        const own = runs.filter(run => run.case === id);
        return {
            id,
            dev: rate(own.filter(run => run.split === 'dev')),
            holdout: rate(own.filter(run => run.split === 'holdout')),
            rate: rate(own),
            passed: own.filter(run => run.status === 'PASS').length,
            failed: own.filter(run => run.status === 'FAIL').length,
            errors: own.filter(run => run.status === 'ERROR').length
        };
    });
    const scored = cases.filter(entry => entry.rate !== undefined);
    const passed = cases.reduce((sum, entry) => sum + entry.passed, 0);
    const total = passed + cases.reduce((sum, entry) => sum + entry.failed, 0);
    return {
        cases,
        friction: totalFriction(runs),
        score: scored.length ? scored.reduce((sum, entry) => sum + entry.rate, 0) / scored.length : undefined,
        passed,
        scoredRuns: total,
        errors: cases.reduce((sum, entry) => sum + entry.errors, 0),
        wilson95: wilson(passed, total),
        cost: runs.reduce((sum, run) => sum + (run.cost ?? 0) + (run.judgeCost ?? 0), 0)
    };
}

export function runLine(run) {
    const failed = run.checks?.filter(check => !check.ok).map(check => check.id) ?? [];
    const extra = run.status === 'ERROR' ? run.error : failed.join(',');
    return `${run.status.padEnd(5)} ${run.case} ${run.split} ${run.n}  ${extra ? `[${String(extra).split('\n')[0].slice(0, 200)}] ` : ''}$${(run.cost ?? 0).toFixed(4)} ${Math.round(run.seconds ?? 0)}s`;
}

export function table(summary, utilization) {
    const width = Math.max(4, ...summary.cases.map(entry => entry.id.length));
    const row = cells => cells[0].padEnd(width) + cells.slice(1).map(cell => String(cell).padStart(9)).join('');
    const interval = summary.wilson95 ? `${percent(summary.wilson95[0])}-${percent(summary.wilson95[1])}` : '-';
    return [
        row(['case', 'dev', 'holdout', 'pass', 'fail', 'error']),
        ...summary.cases.map(entry => row([entry.id, percent(entry.dev), percent(entry.holdout), entry.passed, entry.failed, entry.errors])),
        `score (mean of case pass rates): ${percent(summary.score)}`,
        `pooled: ${summary.passed}/${summary.scoredRuns} passed, 95% Wilson ${interval}, errors excluded: ${summary.errors}`,
        `friction: ${frictionText(summary.friction)}`,
        `list cost: $${summary.cost.toFixed(4)}, five-hour utilization: ${percent(utilization)}`
    ].join('\n');
}

export function markdown(results) {
    const lines = [`# ${results.label}`, '', `config \`${results.config}\` (ref ${results.gitRef?.slice(0, 10) ?? '-'}, sha256 ${results.configSha256?.slice(0, 12) ?? '-'}), claude ${results.claudeVersion ?? '-'}, started ${results.startedAt}`, '', '```', table(results.summary, results.utilization), '```', '', '## Failures and errors', ''];
    for (const run of results.runs.filter(entry => entry.status !== 'PASS')) {
        lines.push(`- ${runLine(run)}`);
        for (const check of run.checks?.filter(entry => !entry.ok) ?? []) {
            lines.push(`    - ${check.id}: ${check.detail ?? ''}`);
        }
    }
    if (results.skipped?.length) {
        lines.push('', `Not launched (utilization limit): ${results.skipped.join(', ')}`);
    }
    return `${lines.join('\n')}\n`;
}

export function compare(a, b) {
    const left = summarise(a.runs);
    const right = summarise(b.runs);
    const ids = [...new Set([...left.cases, ...right.cases].map(entry => entry.id))].sort();
    const width = Math.max(17, ...ids.map(id => id.length));
    const delta = (x, y) => x === undefined || y === undefined ? '-' : `${y >= x ? '+' : ''}${Math.round((y - x) * 100)}`;
    const count = entry => entry && entry.rate !== undefined ? `${percent(entry.rate)} (${entry.passed}/${entry.passed + entry.failed})` : '-';
    const row = (id, x, y, d) => `${id.padEnd(width)}${x.padStart(13)}${y.padStart(13)}${d.padStart(8)}`;
    return [
        `A = ${a.label} (${a.config})   B = ${b.label} (${b.config})`,
        row('case', 'A', 'B', 'delta'),
        ...ids.map(id => {
            const x = left.cases.find(entry => entry.id === id);
            const y = right.cases.find(entry => entry.id === id);
            return row(id, count(x), count(y), delta(x?.rate, y?.rate));
        }),
        row('score', percent(left.score), percent(right.score), delta(left.score, right.score)),
        '',
        ...FRICTION_KEYS.map(key => {
            const [x, y] = [left.friction[key], right.friction[key]];
            return row(key, String(x), String(y), `${y >= x ? '+' : ''}${y - x}`);
        }),
        `config sha256: A ${a.configSha256?.slice(0, 12) ?? '-'}  B ${b.configSha256?.slice(0, 12) ?? '-'}`
    ].join('\n');
}
