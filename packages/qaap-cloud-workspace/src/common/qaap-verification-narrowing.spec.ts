// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    isUnusableNarrowedRun, narrowVerificationScripts, resolveAffectedWorkspaces, verificationScriptName, type QaapVerificationNarrowingInput, type QaapVerificationWorkspace,
} from './qaap-verification-narrowing';

const HEAD = '0123456789abcdef0123456789abcdef01234567';
const workspace = (name: string, dependencies: string[] = [], scripts: Record<string, string> = { test: 'mocha', lint: 'eslint .' }): QaapVerificationWorkspace =>
    ({ directory: `packages/${name}`, name: `@app/${name}`, scripts, dependencies: dependencies.map(dependency => `@app/${dependency}`) });
const input = (overrides: Partial<QaapVerificationNarrowingInput>): QaapVerificationNarrowingInput =>
    ({ rootScripts: {}, workspaces: [], changedPaths: ['src/a.ts'], baselineHead: HEAD, fileExists: () => true, ...overrides });
const suffixes = (scripts: string[], overrides: Partial<QaapVerificationNarrowingInput>): Record<string, string> =>
    Object.fromEntries([...narrowVerificationScripts(scripts, input(overrides))].map(([script, variant]) => [script, variant.suffix]));

describe('qaap-verification-narrowing', () => {

    const chain = [workspace('core'), workspace('ui', ['core']), workspace('app', ['ui']), workspace('docs')];

    it('covers the changed packages and everything that depends on them', () => {
        expect(resolveAffectedWorkspaces(chain, ['packages/ui/src/a.ts'])?.map(entry => entry.name)).to.deep.equal(['@app/ui', '@app/app']);
        expect(resolveAffectedWorkspaces(chain, ['packages/core/src/a.ts'])).to.have.length(3);
    });

    it('covers everything when a change is outside the packages', () => {
        expect(resolveAffectedWorkspaces(chain, ['packages/ui/src/a.ts', 'tsconfig.json'])).to.equal(undefined);
    });

    it('covers only the changed packages when too many others depend on them', () => {
        const many = [workspace('core'), ...Array.from({ length: 9 }, (_, index) => workspace(`p${index}`, ['core']))];
        expect(resolveAffectedWorkspaces(many, ['packages/core/a.ts'])?.map(entry => entry.name)).to.deep.equal(['@app/core']);
    });

    it('runs a script that fans out, also through another script, in the affected packages that have it', () => {
        const rootScripts = { test: 'npm run -s test:all', 'test:all': 'lerna run --scope "@app/!(example-)*" test --stream', lint: 'eslint .', build: 'npm run build --workspaces' };
        expect(suffixes(['build', 'test', 'lint'], { rootScripts, workspaces: chain, changedPaths: ['packages/ui/a.ts'] }))
            .to.deep.equal({ test: ' -w @app/ui -w @app/app' });
    });

    it('keeps a script whole when it does anything besides the same script of the packages', () => {
        const narrows = (test: string): boolean => 'test' in suffixes(['test'], {
            rootScripts: { test, compile: 'lerna run compile', bundle: 'node bundle.js', all: 'turbo run test' }, workspaces: chain, changedPaths: ['packages/ui/a.ts'],
        });
        for (const command of ['lerna run test', 'npm run test --workspaces --if-present', 'npm test -ws', 'turbo test --cache-dir=.x', 'npm run all && npm run all', 'cd packages/docs && npm run test']) {
            expect(narrows(command), command).to.equal(true);
        }
        for (const command of ['npm run compile && npm run bundle', 'npm run all && npm run bundle', 'lerna run compile', 'lerna run compile test', 'lerna run test && node after.js',
            'lerna run test; node after.js', 'cd packages/docs && npm run test && node after.js', 'cd scripts && npm run test', 'npm run test', 'turbo run test lint']) {
            expect(narrows(command), command).to.equal(false);
        }
    });

    it('never puts a name that is not a package name in the command', () => {
        const odd: QaapVerificationWorkspace = { ...workspace('ui'), name: 'x; rm -rf ~' };
        expect(suffixes(['test'], { rootScripts: { test: 'lerna run test' }, workspaces: [odd], changedPaths: ['packages/ui/a.ts'] })).to.deep.equal({});
    });

    it('runs the tests related to the changed source files with vitest and jest', () => {
        expect(suffixes(['test'], { rootScripts: { test: 'vitest run' } })).to.deep.equal({ test: ' -- --changed 0123456789ab --passWithNoTests' });
        expect(suffixes(['test'], { rootScripts: { test: 'cross-env TZ=UTC jest --ci' } })).to.deep.equal({ test: ' -- --changedSince=0123456789ab --passWithNoTests' });
    });

    it('keeps the whole suite when related tests cannot be told for sure', () => {
        const test = 'vitest run';
        for (const changedPath of ['src/a.css', 'tests/data.json', 'vite.config.ts', 'src/__fixtures__/a.ts', 'src/setupTests.ts', 'package.json']) {
            expect(suffixes(['test'], { rootScripts: { test }, changedPaths: ['src/a.ts', changedPath] }), changedPath).to.deep.equal({});
        }
        expect(suffixes(['test'], { rootScripts: { test }, fileExists: () => false }), 'deleted file').to.deep.equal({});
        expect(suffixes(['test'], { rootScripts: { test }, baselineHead: undefined }), 'no commit').to.deep.equal({});
        expect(suffixes(['test'], { rootScripts: { test }, baselineHead: '$(id)' }), 'not a commit').to.deep.equal({});
        for (const other of ['node --test', 'vitest run && node after.js', 'jest --findRelatedTests src/a.ts', 'react-scripts test']) {
            expect(suffixes(['test'], { rootScripts: { test: other } }), other).to.deep.equal({});
        }
    });

    it('reads the script out of a narrowed command', () => {
        expect(verificationScriptName('npm run test:unit -w @app/ui')).to.equal('test:unit');
        expect(verificationScriptName('Qaap change-scope limit')).to.equal(undefined);
    });

    it('takes a broken import as a failure of the task, not as an unusable run', () => {
        expect(isUnusableNarrowedRun("Error: Cannot find module './gone'")).to.equal(false);
        expect(isUnusableNarrowedRun('CACError: Unknown option `--changed`')).to.equal(true);
    });
});
