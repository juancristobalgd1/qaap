// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { parseQaapScriptPinnedPort, parseQaapViteConfigServerPort } from './qaap-project-config-port';

describe('parseQaapScriptPinnedPort', () => {

    it('reads a --port value in both spaced and equals forms', () => {
        expect(parseQaapScriptPinnedPort('vite --port 5199')).to.equal(5199);
        expect(parseQaapScriptPinnedPort('vite --port=5199')).to.equal(5199);
        expect(parseQaapScriptPinnedPort('npx vite --port=5300 --host')).to.equal(5300);
    });

    it('reads a -p value in both spaced and equals forms', () => {
        expect(parseQaapScriptPinnedPort('next dev -p 4000')).to.equal(4000);
        expect(parseQaapScriptPinnedPort('next dev -p=4000')).to.equal(4000);
        expect(parseQaapScriptPinnedPort('http-server -p 8080 .')).to.equal(8080);
    });

    it('reads the positional port of python3 -m http.server', () => {
        expect(parseQaapScriptPinnedPort('python3 -m http.server 5173')).to.equal(5173);
    });

    it('ignores placeholders and environment references', () => {
        expect(parseQaapScriptPinnedPort('python3 -m http.server {{PORT}}')).to.equal(undefined);
        expect(parseQaapScriptPinnedPort('vite --port {{PORT}}')).to.equal(undefined);
        expect(parseQaapScriptPinnedPort('vite --port $PORT')).to.equal(undefined);
        expect(parseQaapScriptPinnedPort('vite --port ${PORT}')).to.equal(undefined);
    });

    it('rejects numbers that are not whole usable ports', () => {
        expect(parseQaapScriptPinnedPort('vite --port 5199x')).to.equal(undefined);
        expect(parseQaapScriptPinnedPort('vite --port 80')).to.equal(undefined);
        expect(parseQaapScriptPinnedPort('vite --port 70000')).to.equal(undefined);
        expect(parseQaapScriptPinnedPort('python3 -m http.server 80')).to.equal(undefined);
    });

    it('returns undefined when the command pins no port', () => {
        expect(parseQaapScriptPinnedPort('vite')).to.equal(undefined);
        expect(parseQaapScriptPinnedPort('')).to.equal(undefined);
    });

    it('does not read a -p or --port that is part of another word', () => {
        expect(parseQaapScriptPinnedPort('tool --export 5199')).to.equal(undefined);
    });

    it('keeps the first usable port when a command repeats the flag', () => {
        expect(parseQaapScriptPinnedPort('vite --port 80 --port 5199')).to.equal(5199);
    });
});

describe('parseQaapViteConfigServerPort (common module)', () => {

    it('reads server.port and ignores preview.port', () => {
        expect(parseQaapViteConfigServerPort('export default { preview: { port: 4173 }, server: { port: 5199 } };')).to.equal(5199);
        expect(parseQaapViteConfigServerPort('export default { preview: { port: 4173 } };')).to.equal(undefined);
    });
});
