// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { isQaapViteEnvProbeMiss } from './qaap-dev-preview-endpoint-timeline';

describe('Qaap /@vite/env probe on a non-Vite dev server', () => {
    it('answers a 403/404 GET of the probe path with an empty module', () => {
        expect(isQaapViteEnvProbeMiss('/@vite/env', 'GET', 403)).to.equal(true);
        expect(isQaapViteEnvProbeMiss('/qaap-preview/p1/@vite/env', 'GET', 404)).to.equal(true);
        expect(isQaapViteEnvProbeMiss('/@vite/env?t=123', undefined, 404)).to.equal(true);
    });

    it('leaves a real Vite answer, other paths, other methods and server errors alone', () => {
        expect(isQaapViteEnvProbeMiss('/@vite/env', 'GET', 200)).to.equal(false);
        expect(isQaapViteEnvProbeMiss('/@vite/client', 'GET', 404)).to.equal(false);
        expect(isQaapViteEnvProbeMiss('/web/style.css', 'GET', 404)).to.equal(false);
        expect(isQaapViteEnvProbeMiss('/@vite/env', 'POST', 404)).to.equal(false);
        expect(isQaapViteEnvProbeMiss('/@vite/env', 'GET', 500)).to.equal(false);
    });
});
