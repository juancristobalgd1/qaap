// Copyright (C) 2026 Qaap contributors.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vpsDeploy = fs.readFileSync(path.join(ROOT, '.github/workflows/qaap-vps-deploy.yml'), 'utf8');
const stagingDeploy = fs.readFileSync(path.join(ROOT, '.github/workflows/qaap-staging-deploy.yml'), 'utf8');
const stagingUpdate = fs.readFileSync(path.join(ROOT, 'scripts/qaap-staging-update.sh'), 'utf8');
const cicd = fs.readFileSync(path.join(ROOT, '.github/workflows/ci-cd.yml'), 'utf8');
const guards = fs.readFileSync(path.join(ROOT, '.github/workflows/qaap-guards.yml'), 'utf8');

function jobBlock(workflowText, jobId) {
    const marker = `\n  ${jobId}:\n`;
    const start = workflowText.indexOf(marker);
    assert.notEqual(start, -1, `missing job ${jobId}`);
    const rest = workflowText.slice(start + marker.length);
    const nextJob = rest.search(/\n  [a-zA-Z0-9_-]+:\n/);
    return nextJob === -1 ? rest : rest.slice(0, nextJob);
}

test('qaap-vps-deploy preserves Rioja P0 and pre-deploy e2e gates', () => {
    const gate = jobBlock(vpsDeploy, 'gate');
    assert.match(gate, /OPENROUTER_API_KEY:\s*mock-rioja-e2e/);
    assert.match(gate, /npm run rioja-ui-flow-eval/);
    assert.match(gate, /node scripts\/qaap-restart-resume-e2e\.mjs/);
    assert.match(gate, /node scripts\/qaap-task-to-pr-e2e\.mjs/);
    assert.match(gate, /node scripts\/qaap-task-plan-fanout-e2e\.mjs/);
    assert.match(gate, /node scripts\/qaap-external-task-e2e\.mjs/);
});

test('qaap-vps-deploy ci_tests job requires Linux Node 22 & 24 unit tests for exact SHA with minimal permissions', () => {
    const ciTests = jobBlock(vpsDeploy, 'ci_tests');
    assert.match(ciTests, /needs:\s*resolve_source/);
    assert.match(ciTests, /contents:\s*read/);
    assert.match(ciTests, /actions:\s*read/);
    assert.doesNotMatch(ciTests, /write/);
    assert.match(ciTests, /node scripts\/qaap-verify-ci-unit-tests\.mjs/);
    assert.match(ciTests, /--sha "\$\{\{ needs\.resolve_source\.outputs\.sha \}\}"/);
});

test('qaap-vps-deploy stage_and_verify validates immutable digest on staging before prod with rollback on failure', () => {
    const stage = jobBlock(vpsDeploy, 'stage_and_verify');
    assert.match(stage, /needs:\s*\[gate, ci_tests, publish_image, verify_image\]/);
    assert.match(stage, /needs\.ci_tests\.result == 'success'/);
    assert.match(stage, /needs\.publish_image\.result == 'success'/);
    assert.match(stage, /needs\.verify_image\.result == 'success'/);
    assert.match(stage, /environment:\s*Preview/);
    assert.match(stage, /group:\s*qaap-staging-deploy/);
    assert.match(stage, /cancel-in-progress:\s*false/);
    assert.match(stage, /QAAP_STAGING_IMAGE:\s*\$\{\{ needs\.publish_image\.outputs\.image \}\}/);
    assert.match(stage, /--copy-operator-data false --op-id "\$STAGE_OP_ID"/);
    assert.match(stage, /scripts\/qaap-theia-service\.sh/);
    assert.match(stage, /QAAP_EXPECTED_BUILD_SHA:\s*\$\{\{ needs\.publish_image\.outputs\.source_sha \}\}/);
    assert.match(stage, /qaap-verify-launch-readiness\.sh/);
    assert.match(stage, /qaap-verify-auth-api-gate\.sh/);
    assert.match(stage, /steps\.deploy_staging\.outcome == 'failure' \|\| steps\.verify_staging\.outcome == 'failure'/);
    assert.match(stage, /bash "\$TMP_SCRIPT" rollback --op-id "\$STAGE_OP_ID"/);
});

test('qaap-vps-deploy production deploy requires ci_tests and stage_and_verify success', () => {
    const deploy = jobBlock(vpsDeploy, 'deploy');
    assert.match(deploy, /needs:\s*\[gate, ci_tests, publish_image, verify_image, stage_and_verify\]/);
    assert.match(deploy, /needs\.ci_tests\.result == 'success'/);
    assert.match(deploy, /needs\.stage_and_verify\.result == 'success'/);
    assert.match(deploy, /qaap-vps-update\.sh/);
});

test('qaap-vps-deploy reconciles staging with active production image if production deploy fails', () => {
    const reconcile = jobBlock(vpsDeploy, 'reconcile_staging');
    assert.match(reconcile, /needs:\s*\[stage_and_verify, deploy\]/);
    assert.match(reconcile, /needs\.stage_and_verify\.result == 'success'/);
    assert.match(reconcile, /needs\.deploy\.result != 'success'/);
    assert.match(reconcile, /environment:\s*Preview/);
    assert.match(reconcile, /group:\s*qaap-staging-deploy/);
    assert.match(reconcile, /cancel-in-progress:\s*false/);
    assert.match(reconcile, /bash "\$TMP_SCRIPT" reconcile --op-id "\$STAGE_OP_ID"/);
    assert.match(stagingUpdate, /reconcile\)\s*[\s\S]*with_staging_lock[\s\S]*do_reconcile/);
    assert.match(stagingUpdate, /do_reconcile\(\)\s*\{[\s\S]*do_resolve_prod_image[\s\S]*do_rollback "\$req_op_id"/);
    assert.doesNotMatch(vpsDeploy, /gh workflow run qaap-staging-deploy\.yml/);
});

test('qaap-staging-deploy preserves manual dispatch flows, master trust boundary, and shared concurrency', () => {
    assert.match(stagingDeploy, /workflow_dispatch:/);
    assert.match(stagingDeploy, /options:\s*\[deploy, build, stop\]/);
    assert.match(stagingDeploy, /copy_operator_data:/);
    assert.match(stagingDeploy, /group:\s*qaap-staging-deploy/);
    assert.match(stagingDeploy, /cancel-in-progress:\s*false/);
    const stage = jobBlock(stagingDeploy, 'stage');
    assert.match(stage, /github\.ref == 'refs\/heads\/master'/);
    assert.match(stage, /bash "\$TMP_SCRIPT" deploy --image "\$QAAP_STAGING_IMAGE" --copy-operator-data "\$COPY_DATA"/);
    assert.match(stage, /bash "\$TMP_SCRIPT" stop/);
});

test('ci-cd.yml 7C matrix and Linux job names remain intact', () => {
    assert.match(cicd, /name:\s*Build and Test \(\$\{\{ matrix\.os \}\}, node-\$\{\{ matrix\.node \}\}\)/);
    assert.match(cicd, /\["windows-2022", "ubuntu-22\.04", "macos-15"\]/);
    assert.match(cicd, /node:\s*\[22\.x, 24\.x\]/);
});

test('qaap-guards.yml runs all 7B offline regression suites', () => {
    assert.match(guards, /node --test scripts\/qaap-verify-ci-unit-tests\.test\.mjs/);
    assert.match(guards, /bash scripts\/qaap-staging-update\.test\.sh/);
    assert.match(guards, /node --test scripts\/qaap-promotion-workflows\.test\.mjs/);
});
