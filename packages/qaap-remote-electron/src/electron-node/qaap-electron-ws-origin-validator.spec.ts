// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as http from 'http';
import { expect } from 'chai';
import { QaapElectronWsOriginValidator } from './qaap-electron-ws-origin-validator';

describe('QaapElectronWsOriginValidator', () => {

    const validator = (tunnelPorts: number[]): QaapElectronWsOriginValidator => {
        const instance = new QaapElectronWsOriginValidator();
        Object.assign(instance, {
            backendRemoteService: { isRemoteServer: () => false },
            remoteConnections: { getConnectionFromPort: (port: number) => tunnelPorts.includes(port) ? { localPort: port } : undefined },
        });
        return instance;
    };
    const request = (origin?: string): http.IncomingMessage => ({ headers: origin === undefined ? {} : { origin } }) as http.IncomingMessage;

    it('keeps accepting the desktop window itself, as Theia does', () => {
        expect(validator([]).allowWsUpgrade(request())).to.equal(true);
        expect(validator([]).allowWsUpgrade(request('file://'))).to.equal(true);
        expect(validator([]).allowWsUpgrade(request('null'))).to.equal(true);
    });

    it('accepts the window of a live SSH connection (its tunnel port)', () => {
        expect(validator([49613]).allowWsUpgrade(request('http://localhost:49613'))).to.equal(true);
        expect(validator([49613]).allowWsUpgrade(request('http://127.0.0.1:49613'))).to.equal(true);
    });

    it('refuses any other localhost page and any other origin', () => {
        expect(validator([49613]).allowWsUpgrade(request('http://localhost:3000'))).to.equal(false);
        expect(validator([]).allowWsUpgrade(request('http://localhost:49613'))).to.equal(false);
        expect(validator([49613]).allowWsUpgrade(request('https://localhost:49613'))).to.equal(false);
        expect(validator([49613]).allowWsUpgrade(request('http://evil.example:49613'))).to.equal(false);
        expect(validator([49613]).allowWsUpgrade(request('http://localhost:49613.evil.example'))).to.equal(false);
    });
});
