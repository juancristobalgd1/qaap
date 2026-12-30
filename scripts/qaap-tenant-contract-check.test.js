// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { check } = require('./qaap-tenant-contract-check');

const NODE = 'packages/qaap-cloud-workspace/src/node';

function repository(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-contract-check-'));
    const all = {
        [`${NODE}/qaap-tenant-backend-contract.ts`]: 'const CONTRACT_FILES: readonly string[] = [\n    \'@theia/qaap-cloud-workspace/lib/node/listed.js\',\n];\n',
        [`${NODE}/listed.ts`]: 'export const H = \'x-qaap-signed\'; QaapTenantBusyProbe.verify(x);\n',
        ...files,
    };
    for (const [file, text] of Object.entries(all)) {
        if (text !== undefined) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), text);
        }
    }
    return root;
}

function problems(files, options = { exemptFiles: {}, otherHeaders: {} }) {
    const root = repository(files);
    try {
        return check(root, options);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

test('this repository passes', () => {
    assert.deepStrictEqual(check(path.resolve(__dirname, '..')), []);
});

test('accepts a listed file, comments, specs and another use of a listed header', () => {
    assert.deepStrictEqual(problems({
        [`${NODE}/reader.ts`]: '// QaapTenantBusyProbe.verify\n/* createQaapTenantBackendAssertion */\nreq.headers[\'x-qaap-signed\'];\n',
        [`${NODE}/reader.spec.ts`]: 'QaapTenantBusyProbe.verify(x); \'x-qaap-invented\';\n',
    }), []);
});

test('fails when a listed file was renamed', () => {
    const found = problems({ [`${NODE}/listed.ts`]: undefined });
    assert.match(found.join('\n'), /listed\.ts is in CONTRACT_FILES but does not exist/);
});

test('fails when another file starts using the channel', () => {
    const found = problems({ [`${NODE}/new-route.ts`]: 'app.get(\'/x\', () => QaapTenantBusyProbe.verify(probe));\n' });
    assert.strictEqual(found.length, 1);
    assert.match(found[0], /new-route\.ts uses the control plane <-> tenant backend channel/);
});

test('fails on an unknown header, whatever its case, until it is classified', () => {
    const files = { [`${NODE}/new-header.ts`]: 'res.setHeader(\'X-Qaap-New\', \'1\');\n' };
    assert.match(problems(files).join('\n'), /new-header\.ts uses the header x-qaap-new/);
    assert.deepStrictEqual(problems(files, { exemptFiles: {}, otherHeaders: { 'x-qaap-new': 'browser' } }), []);
});

test('fails when the orchestrator signs a request to an unknown path', () => {
    const file = `${NODE}/qaap-docker-orchestrator.ts`;
    const options = { exemptFiles: { [file]: { reason: 'reason', noRequests: true } }, otherHeaders: {} };
    assert.deepStrictEqual(problems({ [file]: 'this.fetchSignedTenantJson(target, QAAP_TENANT_PUSH_OUTBOX_PATH, 5);\n' }, options), []);
    assert.match(problems({ [file]: 'this.fetchSignedTenantJson(target, QAAP_NEW_PATH, 5);\n' }, options).join('\n'), /signed request to QAAP_NEW_PATH/);
});

test('fails when the orchestrator reads an answer of a backend itself', () => {
    const file = `${NODE}/qaap-docker-orchestrator.ts`;
    const options = { exemptFiles: { [file]: { reason: 'reason', noRequests: true } }, otherHeaders: {} };
    const text = 'ensureTenantBackend(login);\n';
    assert.deepStrictEqual(problems({ [file]: text }, options), []);
    assert.match(problems({ [file]: `${text}http.get({ host: target.host }, read);\n` }, options).join('\n'), /sends a request of its own/);
});

const BLIND_BEFORE = {
    'a new signer': 'crypto.createHmac(\'sha256\', secret);',
    'a plain request to the backend': 'const t = await docker.ensureTenantBackend(l, r); http.request({ host: t.host, path: \'/new\' });',
    'a header without the qaap prefix': 'res.setHeader(\'x-tenant-plan\', v);',
    'a header built in a template': 'res.setHeader(`x-qaap-${kind}`, v);',
    'a header in double quotes': 'res.setHeader("x-qaap-new2", v);',
    'a header after a string that looks like a comment': 'const u = \'http://x\'; res.setHeader(\'x-qaap-new3\', v);',
    'a header between strings that look like a block comment': 'const g = \'packages/*\'; res.setHeader(\'x-qaap-new4\', v); const h = \'a*/b\';',
};
for (const [label, text] of Object.entries(BLIND_BEFORE)) {
    test(`fails on ${label}`, () => {
        assert.strictEqual(problems({ [`${NODE}/new-file.ts`]: `${text}\n` }).length, 1);
    });
}

test('accepts standard headers', () => {
    assert.deepStrictEqual(problems({ [`${NODE}/new-file.ts`]: 'req.headers[\'x-forwarded-for\']; res.setHeader(\'X-Frame-Options\', \'DENY\');\n' }), []);
});

test('fails on an exemption that is no longer needed', () => {
    const found = problems({}, { exemptFiles: { [`${NODE}/gone.ts`]: { reason: 'reason' } }, otherHeaders: { 'x-qaap-gone': 'browser' } });
    assert.strictEqual(found.length, 2);
});
