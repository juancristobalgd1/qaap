// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const readWorkflow = name => fs.readFileSync(path.join(root, '.github', 'workflows', name), 'utf8');

function extractExpression(yaml, key) {
    const match = yaml.match(new RegExp(`^\\s*${key}:\\s*\\$\\{\\{\\s*(.+?)\\s*\\}\\}\\s*$`, 'm'));
    assert.ok(match, `Missing expression for ${key}`);
    return match[1];
}

function evalMatrixExpression(expr, ctx) {
    const jsExpr = expr
        .replace(/^fromJSON\(/, '(')
        .replace(/\)$/, ')')
        .replace(/needs\.gate\.outputs\.redundant/g, JSON.stringify(ctx.redundant))
        .replace(/github\.event_name/g, JSON.stringify(ctx.eventName))
        .replace(/github\.event\.action/g, JSON.stringify(ctx.action ?? ''))
        .replace(/github\.event\.label\.name/g, JSON.stringify(ctx.labelName ?? ''))
        .replace(/github\.event\.pull_request\.number/g, JSON.stringify(ctx.prNumber ?? ''))
        .replace(/github\.run_id/g, JSON.stringify(ctx.runId ?? '12345'))
        .replace(/vars\.QAAP_CI_MACOS/g, JSON.stringify(ctx.macosSwitch ?? ''))
        .replace(/github\.workflow/g, JSON.stringify('CI/CD'))
        .replace(/contains\(github\.event\.pull_request\.labels\.\*\.name,\s*'([^']+)'\)/g,
            (_, label) => JSON.stringify((ctx.labels ?? []).includes(label)));
    const result = Function(`"use strict"; return (${jsExpr});`)();
    return typeof result === 'string' ? JSON.parse(result) : result;
}

function computeMatrix(ciCdYaml, ctx) {
    const osExpr = extractExpression(ciCdYaml, 'os');
    const excludeExpr = extractExpression(ciCdYaml, 'exclude');
    const nodeMatch = ciCdYaml.match(/^\s*node:\s*\[([^\]]+)\]/m);
    assert.ok(nodeMatch, 'Missing node matrix list');
    const nodes = nodeMatch[1].split(',').map(s => s.trim());

    const oses = evalMatrixExpression(osExpr, ctx);
    const excludes = evalMatrixExpression(excludeExpr, ctx);

    const combinations = [];
    for (const os of oses) {
        for (const node of nodes) {
            const excluded = excludes.some(item => item.os === os && item.node === node);
            if (!excluded) {
                combinations.push(`${os}|${node}`);
            }
        }
    }
    return combinations;
}

function evalCancelInProgress(ciCdYaml, ctx) {
    const expr = extractExpression(ciCdYaml, 'cancel-in-progress');
    return Boolean(evalMatrixExpression(expr, ctx));
}

test('ci-cd matrix combinations match approved policy for every event', () => {
    const ciCd = readWorkflow('ci-cd.yml');

    const threeLegs = [
        'windows-2022|24.x',
        'ubuntu-22.04|22.x',
        'ubuntu-22.04|24.x',
    ];
    const ciFullLegs = [
        'windows-2022|22.x',
        'windows-2022|24.x',
        'ubuntu-22.04|22.x',
        'ubuntu-22.04|24.x',
    ];
    const sixLegs = [
        'windows-2022|22.x',
        'windows-2022|24.x',
        'ubuntu-22.04|22.x',
        'ubuntu-22.04|24.x',
        'macos-15|22.x',
        'macos-15|24.x',
    ];
    const twoUbuntuLegs = [
        'ubuntu-22.04|22.x',
        'ubuntu-22.04|24.x',
    ];

    // Standard PR (opened / synchronize without ci:full) -> 3 legs
    assert.deepEqual(computeMatrix(ciCd, {
        eventName: 'pull_request',
        action: 'opened',
        labels: [],
        redundant: 'false',
    }), threeLegs);
    assert.equal(evalCancelInProgress(ciCd, {
        eventName: 'pull_request',
        action: 'opened',
    }), false);

    assert.deepEqual(computeMatrix(ciCd, {
        eventName: 'pull_request',
        action: 'synchronize',
        labels: [],
        redundant: 'false',
    }), threeLegs);
    assert.equal(evalCancelInProgress(ciCd, {
        eventName: 'pull_request',
        action: 'synchronize',
    }), true);

    // master push -> 3 legs, never cancelled
    assert.deepEqual(computeMatrix(ciCd, {
        eventName: 'push',
        redundant: 'false',
    }), threeLegs);
    assert.equal(evalCancelInProgress(ciCd, {
        eventName: 'push',
    }), false);

    // ci:full PR -> 4 legs, no macOS, cancel-in-progress
    assert.deepEqual(computeMatrix(ciCd, {
        eventName: 'pull_request',
        action: 'labeled',
        labelName: 'ci:full',
        labels: ['ci:full'],
        redundant: 'false',
    }), ciFullLegs);
    assert.equal(evalCancelInProgress(ciCd, {
        eventName: 'pull_request',
        action: 'labeled',
        labelName: 'ci:full',
    }), true);

    // Nightly schedule -> 6 legs, never cancelled, never redundant
    assert.deepEqual(computeMatrix(ciCd, {
        eventName: 'schedule',
        redundant: 'false',
    }), sixLegs);
    assert.equal(evalCancelInProgress(ciCd, {
        eventName: 'schedule',
    }), false);

    // Manual workflow_dispatch -> 6 legs, never cancelled
    assert.deepEqual(computeMatrix(ciCd, {
        eventName: 'workflow_dispatch',
        redundant: 'false',
    }), sixLegs);
    assert.equal(evalCancelInProgress(ciCd, {
        eventName: 'workflow_dispatch',
    }), false);

    // Redundant PR runs (opened with ci:full, or labeled with another label) -> 2 Ubuntu legs, never cancelled
    assert.deepEqual(computeMatrix(ciCd, {
        eventName: 'pull_request',
        action: 'opened',
        labels: ['ci:full'],
        redundant: 'true',
    }), twoUbuntuLegs);
    assert.deepEqual(computeMatrix(ciCd, {
        eventName: 'pull_request',
        action: 'labeled',
        labelName: 'bug',
        labels: ['bug'],
        redundant: 'true',
    }), twoUbuntuLegs);
    assert.equal(evalCancelInProgress(ciCd, {
        eventName: 'pull_request',
        action: 'labeled',
        labelName: 'bug',
    }), false);
});

test('the QAAP_CI_MACOS variable switches the macOS legs back on', () => {
    const ciCd = readWorkflow('ci-cd.yml');
    const macosLegs = ctx => computeMatrix(ciCd, { redundant: 'false', ...ctx }).filter(leg => leg.startsWith('macos-15'));

    for (const event of [
        { eventName: 'pull_request', action: 'synchronize', labels: [] },
        { eventName: 'push' },
    ]) {
        assert.deepEqual(macosLegs({ ...event, macosSwitch: 'on' }), ['macos-15|24.x']);
        assert.deepEqual(macosLegs({ ...event, macosSwitch: 'off' }), []);
        assert.deepEqual(macosLegs(event), []);
    }
    assert.deepEqual(macosLegs({ eventName: 'pull_request', action: 'labeled', labels: ['ci:full'], macosSwitch: 'on' }),
        ['macos-15|22.x', 'macos-15|24.x']);
    // A redundant run never takes a macOS runner.
    assert.deepEqual(macosLegs({ eventName: 'pull_request', action: 'opened', labels: ['ci:full'], redundant: 'true', macosSwitch: 'on' }), []);
});

test('required check names and #748 Test (headless) compatibility are preserved', () => {
    const ciCd = readWorkflow('ci-cd.yml');
    assert.match(ciCd, /^\s+name:\s*Lint\s*$/m);
    assert.match(ciCd, /^\s+name:\s*Build and Test \(\$\{\{ matrix\.os \}\}, node-\$\{\{ matrix\.node \}\}\)\s*$/m);
    assert.match(ciCd, /^\s+-\s*name:\s*Test \(headless\)\s*$/m);
    assert.match(ciCd, /if:\s*needs\.gate\.outputs\.redundant != 'true'\s*\n\s*shell:\s*bash/);
    assert.doesNotMatch(ciCd, /matrix\.tests/);
    assert.match(ciCd, /QAAP_RUN_QUARANTINED:\s*\$\{\{\s*\(github\.event_name == 'schedule' && '1'\)/);
});

test('least-privilege permissions, nightly schedules, and no deploy-on-schedule invariants hold', () => {
    for (const wf of ['ci-cd.yml', 'qaap-rioja-agent-e2e.yml', 'qaap-mobile-playwright.yml', 'qaap-nightly-audit.yml']) {
        const yaml = readWorkflow(wf);
        assert.match(yaml, /^permissions:\s*\n\s+contents:\s*read\b/m, `${wf} must declare contents: read`);
        assert.match(yaml, /^\s+schedule:\s*\n\s+-\s*cron:/m, `${wf} must have a nightly schedule`);
    }

    for (const deployWf of ['qaap-vps-deploy.yml', 'qaap-staging-deploy.yml', 'qaap-desktop-release.yml']) {
        const yaml = readWorkflow(deployWf);
        assert.doesNotMatch(yaml, /^\s+schedule:/m, `${deployWf} must never run on schedule`);
    }

    const nightlyAudit = readWorkflow('qaap-nightly-audit.yml');
    assert.match(nightlyAudit, /npm audit --omit=dev --audit-level=high --json/);
    assert.match(nightlyAudit, /exit "\$\{audit_exit\}"/);
    assert.match(nightlyAudit, /node scripts\/qaap-transcript-scroll-perf\.mjs/);
});
