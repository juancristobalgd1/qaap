// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { Application, Request, RequestHandler, Response } from '@theia/core/shared/express';
import { QAAP_FRONTEND_CONNECTION_RELEASE_API_PATH } from '../common/qaap-cloud-api-types';
import { QaapFrontendConnectionReleaseEndpoint } from './qaap-frontend-connection-release-endpoint';

const FRONTEND_ID = '3f2b8c1e-9d4a-4b7e-8c21-5a6f0e9d1b23';

interface Answer {
    status: number;
    body?: unknown;
}

function endpointWith(kind: 'authenticated' | 'unauthorized' | 'skip'): { endpoint: QaapFrontendConnectionReleaseEndpoint; marked: string[] } {
    const marked: string[] = [];
    const endpoint = new QaapFrontendConnectionReleaseEndpoint();
    Object.assign(endpoint, {
        auth: { authenticate: () => ({ kind }) },
        connections: { markForClose: (id: string) => { marked.push(id); } },
    });
    return { endpoint, marked };
}

function release(endpoint: QaapFrontendConnectionReleaseEndpoint, request: { headers?: Record<string, string>; body?: unknown }): Answer {
    let handler: ((req: Request, res: Response) => void) | undefined;
    const app = {
        post: (route: string, _parser: RequestHandler, routeHandler: (req: Request, res: Response) => void) => {
            if (route === QAAP_FRONTEND_CONNECTION_RELEASE_API_PATH) {
                handler = routeHandler;
            }
        },
    };
    endpoint.configure(app as unknown as Application);
    const answer: Answer = { status: 200 };
    const res = {
        status: (code: number): unknown => { answer.status = code; return res; },
        json: (body: unknown): unknown => { answer.body = body; return res; },
        end: (): unknown => res,
    };
    handler!({ headers: request.headers ?? {}, body: request.body } as unknown as Request, res as unknown as Response);
    return answer;
}

describe('QaapFrontendConnectionReleaseEndpoint', () => {
    const beacon = { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };

    it('marks the unloaded page\'s frontend id for close (the same-origin pagehide beacon)', () => {
        const { endpoint, marked } = endpointWith('authenticated');
        expect(release(endpoint, { headers: beacon, body: { frontendId: FRONTEND_ID } }).status).to.equal(204);
        expect(marked).to.deep.equal([FRONTEND_ID]);
    });

    it('answers 401 without a session and never touches a connection', () => {
        const { endpoint, marked } = endpointWith('unauthorized');
        expect(release(endpoint, { headers: beacon, body: { frontendId: FRONTEND_ID } }).status).to.equal(401);
        expect(marked).to.deep.equal([]);
    });

    it('answers 400 for anything that is not a frontend id (a UUID)', () => {
        const { endpoint, marked } = endpointWith('authenticated');
        for (const frontendId of [undefined, 42, '', 'not-a-uuid', `${FRONTEND_ID}x`, '../../etc']) {
            expect(release(endpoint, { headers: beacon, body: { frontendId } }).status, String(frontendId)).to.equal(400);
        }
        expect(marked).to.deep.equal([]);
    });

    it('refuses cross-site requests and non-JSON requests without Sec-Fetch-Site, like the other cookie mutations', () => {
        const { endpoint, marked } = endpointWith('authenticated');
        expect(release(endpoint, { headers: { 'sec-fetch-site': 'cross-site' }, body: { frontendId: FRONTEND_ID } }).status).to.equal(403);
        expect(release(endpoint, { headers: { 'content-type': 'text/plain' }, body: { frontendId: FRONTEND_ID } }).status).to.equal(415);
        expect(release(endpoint, { headers: { 'content-type': 'application/json' }, body: { frontendId: FRONTEND_ID } }).status).to.equal(204);
        expect(marked).to.deep.equal([FRONTEND_ID]);
    });
});
