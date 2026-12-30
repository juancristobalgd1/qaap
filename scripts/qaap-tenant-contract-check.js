#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Guards the list of protocol files between the control plane and tenant backends (`CONTRACT_FILES` in
 * packages/qaap-cloud-workspace/src/node/qaap-tenant-backend-contract.ts).
 *
 * After a deploy a backend of the previous release may keep serving only while that protocol is the same. The
 * fingerprint is computed from the listed files at run time, so a change in one of them always changes it; what can go
 * wrong is the list. This check fails when:
 *
 * - a listed file no longer exists (renamed or removed): the fingerprint would be unknown and nothing would be kept;
 * - a file uses the channel (signs or verifies its messages, or opens a connection with its credentials) and is neither
 *   listed nor in EXEMPT_FILES;
 * - an `x-qaap-*` header is declared and is neither in a listed file nor in OTHER_HEADERS;
 * - an exemption is no longer needed.
 *
 * No npm dependency: it runs before `npm ci`.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const CONTRACT = 'packages/qaap-cloud-workspace/src/node/qaap-tenant-backend-contract.ts';

/** Everything that authenticates a message between both sides goes through one of these. */
const CHANNEL = new RegExp([
    'createQaapTenantBackendAssertion', 'verifyQaapTenantBackendAssertion', 'QaapTenantBusyProbe\\.(?:create|verify)',
    'QaapTaskSandboxBrokerAuth\\.', 'getTenantBackendAssertionSecret', 'getTenantBackendConnectionToken', 'fetchSignedTenantJson',
].map(name => `\\b${name}`).join('|'));

/** Files that use the channel without defining any of it, and why. */
const EXEMPT_FILES = {
    'packages/qaap-cloud-workspace/src/node/qaap-billing-endpoint.ts': 'reads the plan of the assertion, whose format is listed',
    'packages/qaap-cloud-workspace/src/node/qaap-docker-orchestrator.ts': 'creates the backend: its configuration is compared in full',
    'packages/qaap-cloud-workspace/src/node/qaap-tenant-backend-proxy.ts': 'forwards browser traffic; the assertion and route headers are listed',
    'packages/qaap-shared-core/src/node/qaap-github-auth-guard.ts': 'verifies the assertion, whose format is listed',
};

/** Signed requests of the orchestrator (exempt above): each path constant must be known here. */
const ORCHESTRATOR = 'packages/qaap-cloud-workspace/src/node/qaap-docker-orchestrator.ts';
const SIGNED_PATHS = ['QAAP_TENANT_RUNTIME_API_PATH', 'QAAP_TENANT_PUSH_OUTBOX_PATH', 'QAAP_TENANT_SELF_REPAIR_OUTBOX_PATH'];

/** `x-qaap-*` headers that never travel between the control plane and a tenant backend. */
const OTHER_HEADERS = {
    'x-qaap-attachment-name': 'browser', 'x-qaap-attachment-type': 'browser', 'x-qaap-bg-token': 'agent', 'x-qaap-delegation-token': 'agent',
    'x-qaap-gate-arm-nonce': 'agent', 'x-qaap-gate-client-errors': 'agent', 'x-qaap-gate-token': 'agent', 'x-qaap-git-token': 'agent',
    'x-qaap-live-epoch': 'browser', 'x-qaap-live-seq': 'browser', 'x-qaap-static-origin': 'control plane to browser',
    'x-qaap-preview-referer-id': 'inside one backend', 'x-qaap-preview-waiting': 'browser', 'x-qaap-task-token': 'agent',
    'x-qaap-visual-preview': 'browser', 'x-qaap-visual-result': 'browser', 'x-qaap-visual-target': 'browser',
};

function sources(root, directory) {
    const found = [];
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
        const file = `${directory}/${entry.name}`;
        if (entry.isDirectory()) {
            if (entry.name !== 'test') {
                found.push(...sources(root, file));
            }
        } else if (/\.tsx?$/.test(entry.name) && !/\.(?:slow-|ui-)?spec\.tsx?$|\.d\.ts$/.test(entry.name)) {
            found.push(file);
        }
    }
    return found;
}

/** Comments do not count: they mention the channel all over the place. */
function code(text) {
    return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
}

/** @returns {string[]} the problems found under `root`, empty when the list is right. */
function check(root, options = {}) {
    const exemptFiles = options.exemptFiles ?? EXEMPT_FILES;
    const otherHeaders = options.otherHeaders ?? OTHER_HEADERS;
    const problems = [];
    const list = /CONTRACT_FILES[^=]*=\s*\[([\s\S]*?)\];/.exec(fs.readFileSync(path.join(root, CONTRACT), 'utf8'));
    const entries = [...(list ? list[1] : '').matchAll(/'@theia\/([^']+)'/g)].map(match => match[1]);
    if (entries.length === 0) {
        return [`CONTRACT_FILES could not be read from ${CONTRACT}`];
    }
    const listed = new Set(entries.map(entry => `packages/${entry.replace(/^([^/]+)\/lib\/(.*)\.js$/, '$1/src/$2.ts')}`));
    for (const file of listed) {
        if (!fs.existsSync(path.join(root, file))) {
            problems.push(`${file} is in CONTRACT_FILES but does not exist: update the list in ${CONTRACT}`);
        }
    }
    const usedExemptions = new Set();
    const seenHeaders = new Set();
    for (const name of fs.readdirSync(path.join(root, 'packages')).filter(entry => entry.startsWith('qaap-'))) {
        if (!fs.existsSync(path.join(root, 'packages', name, 'src'))) {
            continue;
        }
        for (const file of sources(root, `packages/${name}/src`)) {
            const text = code(fs.readFileSync(path.join(root, file), 'utf8'));
            if (CHANNEL.test(text) && !listed.has(file)) {
                if (exemptFiles[file]) {
                    usedExemptions.add(file);
                } else {
                    problems.push(`${file} uses the control plane <-> tenant backend channel but is not in CONTRACT_FILES (${CONTRACT}).`
                        + ' Add it, or exempt it with a reason in scripts/qaap-tenant-contract-check.js if it defines nothing of the protocol');
                }
            }
            for (const [, header] of text.matchAll(/['"`](x-qaap-[a-z0-9-]+)['"`]/gi)) {
                const key = header.toLowerCase();
                seenHeaders.add(key);
                if (!listed.has(file) && !otherHeaders[key] && !declaredInList(root, listed, key)) {
                    problems.push(`${file} uses the header ${key}: declare it in a file of CONTRACT_FILES if it travels between the control plane`
                        + ' and a tenant backend, or add it to OTHER_HEADERS in scripts/qaap-tenant-contract-check.js');
                }
            }
            if (file === ORCHESTRATOR) {
                for (const [, argument] of text.matchAll(/\.fetchSignedTenantJson\(\s*\w+,\s*([^,]+),/g)) {
                    if (!SIGNED_PATHS.some(known => argument.includes(known))) {
                        problems.push(`${file} sends a signed request to ${argument.trim()}: list the file that serves it in CONTRACT_FILES, then add the`
                            + ' path to SIGNED_PATHS in scripts/qaap-tenant-contract-check.js');
                    }
                }
            }
        }
    }
    for (const file of Object.keys(exemptFiles)) {
        if (!usedExemptions.has(file)) {
            problems.push(`${file} no longer needs its exemption in scripts/qaap-tenant-contract-check.js`);
        }
    }
    for (const header of Object.keys(otherHeaders)) {
        if (!seenHeaders.has(header)) {
            problems.push(`the header ${header} no longer exists: remove it from OTHER_HEADERS in scripts/qaap-tenant-contract-check.js`);
        }
    }
    return problems;
}

function declaredInList(root, listed, header) {
    return [...listed].some(file => fs.existsSync(path.join(root, file)) && code(fs.readFileSync(path.join(root, file), 'utf8')).toLowerCase().includes(`'${header}'`));
}

module.exports = { check };

if (require.main === module) {
    const problems = check(path.resolve(__dirname, '..'));
    for (const problem of problems) {
        console.error(`[qaap-tenant-contract] ${problem}`);
    }
    if (problems.length > 0) {
        process.exit(1);
    }
    console.log('[qaap-tenant-contract] OK: every file of the control plane <-> tenant backend channel is in the fingerprint.');
}
