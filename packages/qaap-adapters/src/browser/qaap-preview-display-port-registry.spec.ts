// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    clearQaapPreviewDisplayPortRegistry,
    forgetQaapPreviewDisplayPort,
    forgetQaapPreviewDisplayPortByHostLabel,
    forgetQaapPreviewDisplayPortByPort,
    lookupQaapPreviewDisplayPort,
    lookupQaapPreviewOriginForPort,
    rememberQaapPreviewDisplayPort,
} from './qaap-preview-display-port-registry';

describe('qaap-preview-display-port-registry', () => {

    beforeEach(() => {
        clearQaapPreviewDisplayPortRegistry();
    });

    it('remembers the dev-server port per isolated origin and looks it up by any URL on that origin', () => {
        rememberQaapPreviewDisplayPort('http://aaaa1111bbbb2222cccc3333dddd4444.localhost:53784/app/?qaap_preview_token=x', 5199);
        expect(lookupQaapPreviewDisplayPort('http://aaaa1111bbbb2222cccc3333dddd4444.localhost:53784/other/')).to.equal(5199);
        expect(lookupQaapPreviewDisplayPort('http://other0000.localhost:53784/')).to.equal(undefined);
    });

    it('accepts an origin string as well as a full URL', () => {
        rememberQaapPreviewDisplayPort('http://bbbb1111.localhost:53784', 5200);
        expect(lookupQaapPreviewDisplayPort('http://bbbb1111.localhost:53784/x')).to.equal(5200);
    });

    it('ignores relative URLs, non-http schemes and invalid ports', () => {
        rememberQaapPreviewDisplayPort('/qaap-preview/p1/', 5201);
        expect(lookupQaapPreviewDisplayPort('/qaap-preview/p1/')).to.equal(undefined);
        rememberQaapPreviewDisplayPort('ftp://cccc1111.localhost:53784/', 5202);
        expect(lookupQaapPreviewDisplayPort('ftp://cccc1111.localhost:53784/')).to.equal(undefined);
        rememberQaapPreviewDisplayPort('http://dddd1111.localhost:53784/', 80);
        expect(lookupQaapPreviewDisplayPort('http://dddd1111.localhost:53784/')).to.equal(undefined);
        rememberQaapPreviewDisplayPort('http://dddd1111.localhost:53784/', 5203.5);
        expect(lookupQaapPreviewDisplayPort('http://dddd1111.localhost:53784/')).to.equal(undefined);
    });

    it('keeps hosted preview origins as they are: localhost would not reach them', () => {
        rememberQaapPreviewDisplayPort('https://aaaa9999.preview.example.com/', 5210);
        expect(lookupQaapPreviewDisplayPort('https://aaaa9999.preview.example.com/')).to.equal(undefined);
    });

    it('maps a remembered port back to its most recent origin', () => {
        rememberQaapPreviewDisplayPort('http://eeee1111.localhost:53784/', 5204);
        rememberQaapPreviewDisplayPort('http://eeee2222.localhost:53784/', 5204);
        expect(lookupQaapPreviewOriginForPort(5204)).to.equal('http://eeee2222.localhost:53784');
        // Re-remembering the older origin makes it the most recent one.
        rememberQaapPreviewDisplayPort('http://eeee1111.localhost:53784/', 5204);
        expect(lookupQaapPreviewOriginForPort(5204)).to.equal('http://eeee1111.localhost:53784');
        expect(lookupQaapPreviewOriginForPort(5299)).to.equal(undefined);
    });

    it('is bounded: the oldest origins are evicted past 64 entries', () => {
        rememberQaapPreviewDisplayPort('http://ffff0000.localhost:53784/', 5300);
        for (let i = 1; i <= 64; i++) {
            rememberQaapPreviewDisplayPort(`http://ffff${String(i).padStart(4, '0')}.localhost:53784/`, 5300 + i);
        }
        expect(lookupQaapPreviewDisplayPort('http://ffff0000.localhost:53784/')).to.equal(undefined);
        expect(lookupQaapPreviewDisplayPort('http://ffff0064.localhost:53784/')).to.equal(5364);
    });

    it('forgets a released preview by origin, host label or port', () => {
        const originA = 'http://aaaa1111.localhost:53784';
        const originB = 'http://bbbb2222.localhost:53784';
        const originC = 'http://cccc3333.localhost:53784';
        rememberQaapPreviewDisplayPort(`${originA}/`, 5199);
        rememberQaapPreviewDisplayPort(`${originB}/`, 5200);
        rememberQaapPreviewDisplayPort(`${originC}/`, 5200);

        expect(forgetQaapPreviewDisplayPort(`${originA}/dashboard`)).to.equal(true);
        expect(lookupQaapPreviewDisplayPort(`${originA}/`)).to.equal(undefined);
        expect(lookupQaapPreviewOriginForPort(5199)).to.equal(undefined);
        expect(forgetQaapPreviewDisplayPort(`${originA}/`)).to.equal(false);

        expect(forgetQaapPreviewDisplayPortByHostLabel('cccc3333')).to.equal(true);
        expect(lookupQaapPreviewDisplayPort(`${originC}/`)).to.equal(undefined);
        expect(lookupQaapPreviewOriginForPort(5200)).to.equal(originB);

        expect(forgetQaapPreviewDisplayPortByPort(5200)).to.equal(true);
        expect(lookupQaapPreviewOriginForPort(5200)).to.equal(undefined);
        expect(forgetQaapPreviewDisplayPortByPort(5200)).to.equal(false);
    });
});
