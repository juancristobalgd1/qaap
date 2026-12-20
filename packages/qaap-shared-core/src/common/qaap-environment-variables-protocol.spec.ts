// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_ENV_VARS_NAME_MAX_LENGTH,
    checkQaapEnvVarName,
    isQaapEnvVarScope,
    parseQaapDotEnv,
    qaapEnvVarProjectScope,
} from './qaap-environment-variables-protocol';

const asMap = (content: string): Record<string, string> => Object.fromEntries(parseQaapDotEnv(content).entries.map(entry => [entry.name, entry.value]));

describe('parseQaapDotEnv', () => {
    it('reads KEY=VALUE lines, ignoring blank lines and # comments', () => {
        const result = parseQaapDotEnv('# header\n\nA=1\n  # indented comment\nB = two words  \n');
        expect(result.entries.map(entry => [entry.name, entry.value, entry.line])).to.deep.equal([['A', '1', 3], ['B', 'two words', 5]]);
        expect(result.skippedLines).to.deep.equal([]);
    });

    it('accepts an `export` prefix', () => {
        expect(asMap('export A=1\nexport   B="2"\n')).to.deep.equal({ A: '1', B: '2' });
    });

    it('keeps a # inside quotes and strips an inline comment from an unquoted value', () => {
        expect(asMap('A="x # y"\nB=\'p # q\'\nC=plain # note\nD=a#b\n')).to.deep.equal({ A: 'x # y', B: 'p # q', C: 'plain', D: 'a#b' });
    });

    it('unescapes double quotes only and keeps single quotes literal', () => {
        expect(asMap('A="line1\\nline2 \\"q\\" \\\\"\nB=\'a\\nb\'\n')).to.deep.equal({ A: 'line1\nline2 "q" \\', B: 'a\\nb' });
    });

    it('reads a quoted value that spans lines', () => {
        const result = parseQaapDotEnv('KEY="-----BEGIN\nabc\n-----END"\nAFTER=1\n');
        expect(result.entries.map(entry => [entry.name, entry.value])).to.deep.equal([['KEY', '-----BEGIN\nabc\n-----END'], ['AFTER', '1']]);
    });

    it('accepts an empty value, CRLF line ends and a BOM', () => {
        expect(asMap('\uFEFFA=\r\nB=2\r\n')).to.deep.equal({ A: '', B: '2' });
    });

    it('does not expand variables', () => {
        expect(asMap('A=$HOME/${B}\n')).to.deep.equal({ A: '$HOME/${B}' });
    });

    it('lets the last write of a repeated name win', () => {
        const result = parseQaapDotEnv('A=1\nB=2\nA=3\n');
        expect(result.entries.map(entry => [entry.name, entry.value])).to.deep.equal([['B', '2'], ['A', '3']]);
    });

    it('reports lines without = and unterminated quotes instead of throwing', () => {
        const result = parseQaapDotEnv('nonsense\nA="never closed\nB=1\n');
        expect(result.skippedLines).to.deep.equal([1, 2]);
        // Reading resumes on the line after the broken one.
        expect(result.entries.map(entry => [entry.name, entry.value])).to.deep.equal([['B', '1']]);
    });
});

describe('checkQaapEnvVarName', () => {
    it('accepts letters, digits and underscores, not starting with a digit, in any case', () => {
        for (const name of ['API_KEY', 'api_key', '_x', 'A1', 'MixedCase']) {
            expect(checkQaapEnvVarName(name), name).to.equal(undefined);
        }
    });

    it('rejects malformed names', () => {
        for (const name of ['', '1A', 'A-B', 'A B', 'A.B', 'ÑAME', 'A='.padEnd(QAAP_ENV_VARS_NAME_MAX_LENGTH + 5, 'B')]) {
            expect(checkQaapEnvVarName(name), name).to.equal('invalid');
        }
        expect(checkQaapEnvVarName('A'.repeat(QAAP_ENV_VARS_NAME_MAX_LENGTH + 1))).to.equal('invalid');
    });

    it('rejects reserved and dangerous names whatever their case', () => {
        for (const name of ['PATH', 'path', 'HOME', 'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'QAAP_TOKEN', 'qaap_x', 'GITHUB_TOKEN', 'GIT_ASKPASS']) {
            expect(checkQaapEnvVarName(name), name).to.equal('reserved');
        }
    });
});

describe('Environment variable scopes', () => {
    it('accepts `all` and a lower-case github identity only', () => {
        expect(isQaapEnvVarScope('all')).to.equal(true);
        expect(isQaapEnvVarScope('github:acme/web')).to.equal(true);
        for (const scope of ['', 'ALL', 'github:Acme/Web', 'github:acme', 'github:acme/web/extra', '/repos/acme/web', undefined, 3]) {
            expect(isQaapEnvVarScope(scope), String(scope)).to.equal(false);
        }
    });

    it('derives a project scope in lower case', () => {
        expect(qaapEnvVarProjectScope('Acme', 'Web')).to.equal('github:acme/web');
        expect(qaapEnvVarProjectScope('a b', 'web')).to.equal(undefined);
    });
});
