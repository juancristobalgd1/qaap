// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/**
 * Lint ratchet for `packages/qaap-*`.
 *
 * `eslint.config.mjs` applies `flatConfig` to the Qaap packages on top of the upstream rules. Rules
 * with a large existing backlog (September 2026: ~5.8k findings, mostly `ctx: any` in extracted
 * `*Extracted()` modules) are downgraded to warnings so CI stays green while they are paid down.
 *
 * To tighten: fix a rule's warnings in all qaap packages, then delete its line below so it becomes
 * an error again. Never add a rule here to silence new code.
 *
 * A severity-only override keeps the upstream rule options (e.g. `max-len` code: 180).
 *
 * Never run a bare `eslint --fix` over a qaap package: it also applies the autofixes of the
 * backlog rules below, and some of them are unsafe here (`@theia/shared-dependencies` rewrote
 * `from 'ws'` into the non-existent `'@theia/core/sharedws'`). Disable them for the fix run:
 *   npx eslint --fix $(node -e "require('./scripts/qaap-eslint-ratchet').backlog.forEach(r => console.log('--rule', r + ': off'))") <files>
 */
const QAAP_WARN_BACKLOG = [
    '@typescript-eslint/no-explicit-any',
    // Both were part of the tslint rule set that this list already had as `@typescript-eslint/tslint/config`.
    '@theia/explicit-return-type',
    '@theia/file-header',
    'no-void',
    'no-null/no-null',
    'max-len',
    '@theia/localization-check',
    '@typescript-eslint/no-shadow',
    'no-duplicate-imports',
    '@theia/shared-dependencies',
    'import/no-extraneous-dependencies',
    '@typescript-eslint/consistent-type-definitions',
    '@theia/runtime-import-check',
    '@theia/no-src-import',
    'no-unused-expressions',
    // New in Theia 1.75, after the qaap packages were written with `console`.
    '@theia/named-logger-check',
    // Also new: the preload module reaches core modules that localize on load. Harmless while Qaap ships in English only.
    '@theia/preload-localization-check',
];

const QAAP_RULES = {
    ...Object.fromEntries(QAAP_WARN_BACKLOG.map(rule => [rule, 'warn'])),
    // Same as upstream, but allow the `let timer; const done = () => clearTimeout(timer); timer = …`
    // pattern (read in a closure before its single assignment), which cannot be a `const`.
    'prefer-const': ['error', { destructuring: 'all', ignoreReadBeforeAssign: true }],
    // Qaap-specific guard: an assignment in an argument position overwrites the caller's value
    // (`fooExtracted(this, limit = 8)`); the *Extracted refactor shipped seven such bugs.
    'no-restricted-syntax': ['error',
        // The upstream entry: this rule replaces its options instead of adding to them.
        {
            selector: 'ExportNamedDeclaration > TSEnumDeclaration[const=true]',
            message: 'Do not export `const enum`s; declare a regular `enum` instead.'
        },
        {
            selector: 'CallExpression > AssignmentExpression.arguments',
            message: 'Assignment used as a call argument overwrites the value; pass the variable (or the expression) instead.'
        },
        {
            selector: 'NewExpression > AssignmentExpression.arguments',
            message: 'Assignment used as a constructor argument overwrites the value; pass the variable (or the expression) instead.'
        }
    ],
};

/** Upstream switches these off in specs; the backlog entries above must not bring them back. */
const OFF_IN_SPECS = ['@theia/runtime-import-check', '@theia/shared-dependencies', 'import/no-extraneous-dependencies', 'no-unused-expressions'];

module.exports = {
    backlog: QAAP_WARN_BACKLOG,
    rules: QAAP_RULES,
    /** @type {import('eslint').Linter.Config[]} */
    flatConfig: [
        // Sample Next/Vite fixture apps copied into temp workspaces by Qaap Playwright tests.
        { ignores: ['examples/playwright/src/tests/resources/qaap-*/**'] },
        { files: ['packages/qaap-*/**/*.{ts,tsx,js,jsx,mjs,cjs}'], rules: QAAP_RULES },
        { files: ['packages/qaap-*/**/*.{spec,espec,slow-spec}.{js,ts,tsx}'], rules: Object.fromEntries(OFF_IN_SPECS.map(rule => [rule, 'off'])) },
        { files: ['packages/qaap-*/**/electron-main/**'], rules: { '@theia/named-logger-check': 'off' } }
    ]
};
