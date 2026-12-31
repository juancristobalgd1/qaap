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
 * - a value import (not type-only) of a listed file, followed through packages/qaap-*, is neither listed, exempt, nor in
 *   scripts/qaap-tenant-contract-baseline.txt, or a baseline entry is no longer imported (point 3 of the keep-serving review);
 * - a file uses the channel (signs or verifies its messages, or opens a connection with its credentials) and is neither
 *   listed nor in EXEMPT_FILES;
 * - an `x-*` header is written that is neither in a listed file nor in OTHER_HEADERS, or its name is built in a template;
 * - a file that is exempt because it sends no request of its own sends one;
 * - an exemption is no longer needed.
 *
 * What it cannot see: a header without the `x-` prefix, a changed meaning of a field, or the shape of a payload built in a
 * file that signs nothing. Those need a line in resources/qaap-recreate-tenant-backends.txt.
 *
 * No npm dependency: it runs before `npm ci`.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const CONTRACT = 'packages/qaap-cloud-workspace/src/node/qaap-tenant-backend-contract.ts';

/** Whoever signs or verifies a message between both sides, or asks for the address of a tenant backend, goes through one of these. */
const CHANNEL = new RegExp([
    'createQaapTenantBackendAssertion', 'verifyQaapTenantBackendAssertion', 'QaapTenantBusyProbe\\.(?:create|verify)',
    'QaapTaskSandboxBrokerAuth\\.', 'getTenantBackendAssertionSecret', 'getTenantBackendConnectionToken', 'fetchSignedTenantJson',
    'ensureTenantBackend(?:Ready)?\\(', 'getTenantBackendTarget\\(', 'createHmac\\(',
].map(name => `\\b${name}`).join('|'));

/** A request of its own: files exempt because they define nothing of the protocol must not send any. */
const HTTP_REQUEST = /\bhttps?\.(?:get|request)\(|\bfetch\(/;

/**
 * Files that match and are not part of the protocol, and why. `noRequests` files only pass addresses on: the requests
 * themselves live in listed files (qaap-tenant-backend-channel.ts for the orchestrator).
 */
const EXEMPT_FILES = {
    'packages/qaap-cloud-workspace/src/node/qaap-billing-endpoint.ts': { reason: 'tenant side: reads the plan of the assertion, whose format is listed' },
    'packages/qaap-cloud-workspace/src/node/qaap-docker-orchestrator.ts': { reason: 'creates the backend: everything it is created with is compared', noRequests: true },
    'packages/qaap-cloud-workspace/src/node/qaap-tenant-container-reaper.ts': { reason: 'only wakes a backend', noRequests: true },
    'packages/qaap-cloud-workspace/src/node/qaap-tool-gate-token-service.ts': { reason: 'signs for agents, inside one backend' },
    'packages/qaap-cloud-workspace/src/node/qaap-whop-billing.ts': { reason: 'verifies the payment provider' },
    'packages/qaap-remote-electron/src/electron-node/qaap-known-hosts.ts': { reason: 'SSH known hosts of the desktop app' },
    'packages/qaap-shared-core/src/node/qaap-github-inbox-endpoint.ts': { reason: 'verifies GitHub' },
    'packages/qaap-cloud-workspace/src/node/qaap-tenant-backend-contract.ts': { reason: 'the switch and the list themselves; the broker only reads the switch' },
};

/** Signed requests of the orchestrator (exempt above): each path constant must be known here. */
const ORCHESTRATOR = 'packages/qaap-cloud-workspace/src/node/qaap-docker-orchestrator.ts';
const SIGNED_PATHS = ['QAAP_TENANT_RUNTIME_API_PATH', 'QAAP_TENANT_PUSH_OUTBOX_PATH', 'QAAP_TENANT_SELF_REPAIR_OUTBOX_PATH'];

/** Standard headers and those of other services. */
const KNOWN_HEADERS = /^x-(?:forwarded-|content-type-options$|frame-options$|powered-by$|ratelimit-|hub-signature|github-|api-key$|accel-buffering$|xss-protection$|requested-with$|real-ip$)/;

/** Other `x-*` headers that never travel between the control plane and a tenant backend. */
const OTHER_HEADERS = {
    'x-ai': 'a model provider, not a header', 'x-client-ip': 'dropped from preview shares',
    'x-mcp-lockdown': 'GitHub MCP', 'x-mcp-readonly': 'GitHub MCP',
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

/** Comment lines do not count: they mention the channel all over the place. Whole lines only, so a string cannot hide code. */
function code(text) {
    return text.split(/\r?\n/).filter(line => !/^\s*(?:\/\/|\/\*|\*)/.test(line)).join('\n');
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
                    if (exemptFiles[file].noRequests && HTTP_REQUEST.test(text)) {
                        problems.push(`${file} sends a request of its own: move it to a file of CONTRACT_FILES (for example qaap-tenant-backend-channel.ts)`);
                    }
                } else {
                    problems.push(`${file} uses the control plane <-> tenant backend channel but is not in CONTRACT_FILES (${CONTRACT}).`
                        + ' Add it, or exempt it with a reason in scripts/qaap-tenant-contract-check.js if it defines nothing of the protocol');
                }
            }
            for (const [, header] of text.matchAll(/['"`](x-[a-z0-9-]*[a-z0-9])['"`]/gi)) {
                const key = header.toLowerCase();
                if (KNOWN_HEADERS.test(key)) {
                    continue;
                }
                seenHeaders.add(key);
                if (!listed.has(file) && !otherHeaders[key] && !declaredInList(root, listed, key)) {
                    problems.push(`${file} uses the header ${key}: declare it in a file of CONTRACT_FILES if it travels between the control plane`
                        + ' and a tenant backend, or add it to OTHER_HEADERS in scripts/qaap-tenant-contract-check.js');
                }
            }
            if (!listed.has(file) && /`x-[a-z0-9-]*\$\{/i.test(text)) {
                problems.push(`${file} builds the name of an x-* header: write it out, so it can be checked`);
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
    // Point 3 of the keep-serving review: a listed file's value imports are part of the protocol as well (a change in a
    // dependency changes what the listed file does). Followed transitively through packages/qaap-*; type-only imports
    // are not. Every reached file must be listed, or exempt with a reason; an exempt file is not followed.
    // The dependencies the list does not cover yet are recorded in BASELINE (like the upstream drift baseline): they pass,
    // a new one fails, and an entry that is no longer imported fails, so the baseline can only shrink.
    const baseline = new Set(options.baseline ?? readBaseline(root));
    const usedBaseline = new Set();
    const visited = new Set(listed);
    const queue = [...listed];
    while (queue.length > 0) {
        const file = queue.shift();
        if (!fs.existsSync(path.join(root, file))) {
            continue;
        }
        const text = code(fs.readFileSync(path.join(root, file), 'utf8'));
        for (const target of valueImportTargets(root, file, text)) {
            if (visited.has(target)) {
                continue;
            }
            visited.add(target);
            if (exemptFiles[target]) {
                usedExemptions.add(target);
                continue;
            }
            // Followed either way: a baseline file may import a new dependency.
            queue.push(target);
            if (baseline.has(target)) {
                usedBaseline.add(target);
                continue;
            }
            problems.push(`${target} is imported by ${file} (a value import, not type-only) but is not in CONTRACT_FILES (${CONTRACT}) `
                + `or in the baseline (${BASELINE}). Add it to the list, or exempt it with a reason in scripts/qaap-tenant-contract-check.js`);
        }
    }
    for (const entry of baseline) {
        if (!usedBaseline.has(entry)) {
            problems.push(`${entry} is in the baseline but is no longer imported by the list: remove it from ${BASELINE}`);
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

/** `import` and `export ... from` statements; the clause is what sits between the keyword and `from`. */
const IMPORT_STATEMENT = /\b(?:import|export)\s+([^;'"`]*?)\s*from\s*['"]([^'"]+)['"]/g;

/**
 * The files of packages/qaap-* that `text` (of `file`, a path relative to `root`) imports by value. Type-only clauses
 * (`import type`, or braces made only of `type` names) are skipped; a specifier that is not a qaap file is ignored.
 */
function valueImportTargets(root, file, text) {
    const targets = [];
    for (const [, clause, specifier] of text.matchAll(IMPORT_STATEMENT)) {
        const trimmed = clause.trim();
        if (/^type\s/.test(trimmed)) {
            continue;
        }
        const names = /^\{([\s\S]*)\}$/.exec(trimmed);
        if (names && names[1].split(',').map(name => name.trim()).filter(Boolean).every(name => /^type\s/.test(name))) {
            continue;
        }
        const target = resolveQaapImport(root, file, specifier);
        if (target) {
            targets.push(target);
        }
    }
    return targets;
}

/** The qaap source file a specifier refers to, relative to `root`, or `undefined` when it is not one. */
function resolveQaapImport(root, file, specifier) {
    let candidates;
    if (specifier.startsWith('.')) {
        const base = path.posix.join(path.posix.dirname(file), specifier.replace(/\.js$/, ''));
        candidates = [`${base}.ts`, `${base}/index.ts`];
    } else {
        const match = /^@theia\/(qaap-[^/]+)\/lib\/(.+?)(?:\.js)?$/.exec(specifier);
        if (!match) {
            return undefined;
        }
        candidates = [`packages/${match[1]}/src/${match[2]}.ts`, `packages/${match[1]}/src/${match[2]}/index.ts`];
    }
    return candidates.find(candidate => candidate.startsWith('packages/qaap-') && fs.existsSync(path.join(root, candidate)));
}

/** Value dependencies of the list that are not in CONTRACT_FILES yet, one path per line (`#` starts a comment). */
const BASELINE = 'scripts/qaap-tenant-contract-baseline.txt';

function readBaseline(root) {
    const file = path.join(root, BASELINE);
    if (!fs.existsSync(file)) {
        return [];
    }
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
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
    console.log('[qaap-tenant-contract] OK: every file of the control plane <-> tenant backend channel is in the fingerprint, '
        + `or a known dependency in ${BASELINE} (${readBaseline(path.resolve(__dirname, '..')).length} entries).`);
}
