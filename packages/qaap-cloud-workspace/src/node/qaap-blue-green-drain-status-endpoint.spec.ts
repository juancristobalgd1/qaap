// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { QaapBlueGreenDrainStatusEndpoint } from './qaap-blue-green-drain-status-endpoint';

describe('QaapBlueGreenDrainStatusEndpoint', () => {
    const previous = process.env.QAAP_BG_ENABLE_DRAIN_STATUS;
    const previousBuild = process.env.QAAP_BUILD_SHA;
    afterEach(() => {
        if (previous === undefined) {
            delete process.env.QAAP_BG_ENABLE_DRAIN_STATUS;
        } else {
            process.env.QAAP_BG_ENABLE_DRAIN_STATUS = previous;
        }
        if (previousBuild === undefined) {
            delete process.env.QAAP_BUILD_SHA;
        } else {
            process.env.QAAP_BUILD_SHA = previousBuild;
        }
    });

    it('does not register the internal route unless explicitly enabled', () => {
        delete process.env.QAAP_BG_ENABLE_DRAIN_STATUS;
        let routes = 0;
        new QaapBlueGreenDrainStatusEndpoint().configure({ get: () => { routes++; } } as unknown as Application);
        expect(routes).to.equal(0);
    });

    it('reports real tracked frontend contexts and runner turns on loopback only', () => {
        process.env.QAAP_BG_ENABLE_DRAIN_STATUS = '1';
        process.env.QAAP_BUILD_SHA = 'abcdef123';
        const endpoint = new QaapBlueGreenDrainStatusEndpoint();
        Object.assign(endpoint, {
            connections: { getTrackedConnectionCount: () => 3 },
            activity: { snapshot: () => ({
                observedActiveTurns: 1, turnScope: 'local', turnSourceCoverage: 'observed',
                activeConnections: 2, activeRequests: 1,
            }) },
        });
        let handler: ((req: Request, res: Response) => void) | undefined;
        endpoint.configure({ get: (_path: string, callback: (req: Request, res: Response) => void) => { handler = callback; } } as unknown as Application);

        const response = (address: string): { status: number; body?: unknown; headers: Record<string, string> } => {
            const result = { status: 200, body: undefined as unknown, headers: {} as Record<string, string> };
            const res = {
                status: (status: number): unknown => { result.status = status; return res; },
                end: (): unknown => res,
                setHeader: (name: string, value: string): void => { result.headers[name] = value; },
                json: (body: unknown): unknown => { result.body = body; return res; },
            };
            handler!({ socket: { remoteAddress: address } } as unknown as Request, res as unknown as Response);
            return result;
        };

        const denied = response('10.0.0.2');
        expect(denied.status).to.equal(404);
        expect(denied.body).to.equal(undefined);
        const local = response('::ffff:127.0.0.1');
        expect(local.status).to.equal(200);
        expect(local.headers['Cache-Control']).to.equal('no-store');
        expect(local.body).to.deep.equal({ ready: true, build: 'abcdef123', activeConnections: 2,
            activeRequests: 1, frontendConnections: 3, activeTurns: 1, turnScope: 'local',
            turnCoverage: 'observed', retirementAuthorized: false });
    });
});
