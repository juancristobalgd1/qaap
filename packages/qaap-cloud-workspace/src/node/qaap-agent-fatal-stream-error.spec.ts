// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { createAgentFatalStreamErrorWatcher, detectAgentFatalStreamError } from './qaap-agent-fatal-stream-error';

const CODEX_401_STDERR = 'Error: unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses';

describe('detectAgentFatalStreamError', () => {

    describe('stderr', () => {
        it('reads the Codex 401 line as an auth failure', () => {
            expect(detectAgentFatalStreamError(CODEX_401_STDERR, 'stderr'))
                .to.deep.equal({ kind: 'auth', message: CODEX_401_STDERR });
        });

        it('reads a sign-in prompt as an auth failure', () => {
            expect(detectAgentFatalStreamError('Invalid API key · Please run /login', 'stderr')?.kind).to.equal('auth');
            expect(detectAgentFatalStreamError('Error: not logged in', 'stderr')?.kind).to.equal('auth');
            expect(detectAgentFatalStreamError('authentication failed for the provider', 'stderr')?.kind).to.equal('auth');
        });

        it('reads a credit balance or usage limit as a quota failure', () => {
            expect(detectAgentFatalStreamError('Credit balance is too low', 'stderr')?.kind).to.equal('quota');
            expect(detectAgentFatalStreamError("You've hit your usage limit", 'stderr')?.kind).to.equal('quota');
            expect(detectAgentFatalStreamError('insufficient_quota: You exceeded your current quota', 'stderr')?.kind).to.equal('quota');
        });

        it('reads a missing model as a model failure', () => {
            expect(detectAgentFatalStreamError('model_not_found', 'stderr')?.kind).to.equal('model_unavailable');
            expect(detectAgentFatalStreamError('Error: the model gpt-x does not exist', 'stderr')?.kind).to.equal('model_unavailable');
        });

        it('ignores a transient rate limit that the CLI retries itself', () => {
            expect(detectAgentFatalStreamError('Rate limited, retrying in 2s', 'stderr')).to.be.undefined;
            expect(detectAgentFatalStreamError('429 Too Many Requests, retrying', 'stderr')).to.be.undefined;
        });

        it('ignores a plain log or docs line that names a token, a model or a login route', () => {
            expect(detectAgentFatalStreamError('GET /login 200 12ms', 'stderr')).to.be.undefined;
            expect(detectAgentFatalStreamError('npm WARN token expired? see docs', 'stderr')).to.be.undefined;
            expect(detectAgentFatalStreamError('README: model not found section', 'stderr')).to.be.undefined;
            expect(detectAgentFatalStreamError('The model card was not found in docs/', 'stderr')).to.be.undefined;
        });

        it('reads a weekly usage limit as a quota failure', () => {
            expect(detectAgentFatalStreamError('You have reached your weekly usage limit', 'stderr')?.kind).to.equal('quota');
        });

        it('ignores an ordinary progress line', () => {
            expect(detectAgentFatalStreamError('Reading src/index.ts', 'stderr')).to.be.undefined;
            expect(detectAgentFatalStreamError('', 'stderr')).to.be.undefined;
        });

        it('ignores a line longer than 2000 characters', () => {
            const long = `${CODEX_401_STDERR} ${'x'.repeat(2000)}`;
            expect(detectAgentFatalStreamError(long, 'stderr')).to.be.undefined;
        });
    });

    describe('stdout', () => {
        it('reads a top-level turn.failed with a 401 message as an auth failure', () => {
            const line = '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized"}}';
            expect(detectAgentFatalStreamError(line, 'stdout')).to.deep.equal({ kind: 'auth', message: 'unexpected status 401 Unauthorized' });
        });

        it('reads a top-level error event with a model_not_found message as a model failure', () => {
            const line = '{"type":"error","message":"model_not_found: the model does not exist"}';
            expect(detectAgentFatalStreamError(line, 'stdout')?.kind).to.equal('model_unavailable');
        });

        it('keeps a turn.failed whose text matches no pattern as unknown, so the turn still ends', () => {
            const line = '{"type":"turn.failed","error":{"message":"stream disconnected before completion"}}';
            expect(detectAgentFatalStreamError(line, 'stdout')).to.deep.equal({ kind: 'unknown', message: 'stream disconnected before completion' });
        });

        it('does not stop on a non-matching error event, such as a reconnect notice', () => {
            expect(detectAgentFatalStreamError('{"type":"error","message":"Reconnecting... 1/5"}', 'stdout')).to.be.undefined;
        });

        it('never reads the output of an item: a command that curls a 401 has not failed the turn', () => {
            const line = '{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"unexpected status 401 Unauthorized"}}';
            expect(detectAgentFatalStreamError(line, 'stdout')).to.be.undefined;
        });

        it('ignores plain text and invalid JSON on stdout', () => {
            expect(detectAgentFatalStreamError('Error: unexpected status 401 Unauthorized', 'stdout')).to.be.undefined;
            expect(detectAgentFatalStreamError('{"type":"error","message":"401 Unauthorized"', 'stdout')).to.be.undefined;
        });
    });
});

describe('createAgentFatalStreamErrorWatcher', () => {

    it('joins a stderr line split across chunks and reports it once', () => {
        const watcher = createAgentFatalStreamErrorWatcher('stderr');
        const half = Math.floor(CODEX_401_STDERR.length / 2);
        expect(watcher.push(CODEX_401_STDERR.slice(0, half))).to.be.undefined;
        expect(watcher.push(`${CODEX_401_STDERR.slice(half)}\n`)?.kind).to.equal('auth');
        expect(watcher.push(`${CODEX_401_STDERR}\n`)).to.be.undefined;
    });

    it('reads a stdout event split across chunks', () => {
        const watcher = createAgentFatalStreamErrorWatcher('stdout');
        const line = '{"type":"turn.failed","error":{"message":"You\x27ve hit your usage limit"}}';
        expect(watcher.push(line.slice(0, 20))).to.be.undefined;
        expect(watcher.push(`${line.slice(20)}\n`)?.kind).to.equal('quota');
    });

    it('keeps the stdout and stderr streams apart', () => {
        const stdout = createAgentFatalStreamErrorWatcher('stdout');
        const stderr = createAgentFatalStreamErrorWatcher('stderr');
        expect(stdout.push('Error: unexpected status 401 Unauthorized')).to.be.undefined;
        expect(stderr.push(' and nothing more\n')).to.be.undefined;
    });
});
