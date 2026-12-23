// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_HANDOFF_FEEDBACK_PATH } from '@theia/qaap-adapters/lib/common/qaap-cloud-handoff-transfer-protocol';
import type { QaapFeedbackRequest } from '@theia/qaap-shared-core/lib/common/qaap-feedback-protocol';
import { QaapHandoffLinkEndpoint } from './qaap-handoff-link-endpoint';
import { QaapFeedbackRateLimitError } from './qaap-feedback-store';

type Handler = (req: FakeRequest, res: FakeResponse, next?: () => void) => unknown;

interface FakeRequest {
    method: string;
    originalUrl: string;
    body?: unknown;
    headers: Record<string, string>;
}

interface FakeResponse {
    statusCode: number;
    body: unknown;
    status(code: number): FakeResponse;
    json(payload: unknown): FakeResponse;
    set(name: string, value: string): FakeResponse;
}

function response(): FakeResponse {
    const res: FakeResponse = {
        statusCode: 200,
        body: undefined,
        status(code: number): FakeResponse {
            res.statusCode = code;
            return res;
        },
        json(payload: unknown): FakeResponse {
            res.body = payload;
            return res;
        },
        set(): FakeResponse {
            return res;
        },
    };
    return res;
}

describe('handoff link: desktop feedback route', function (): void {
    this.timeout(10_000);

    const submitted: Array<{ login: string; source: string; request: QaapFeedbackRequest }> = [];
    let rateLimited = false;
    const routes = new Map<string, Handler[]>();
    const uses: Handler[][] = [];

    before(() => {
        const endpoint = new QaapHandoffLinkEndpoint();
        Object.assign(endpoint, {
            auth: {
                resolveHandoffLinkToken: (req: FakeRequest) => req.headers.authorization === 'Bearer qaap_lnk_good'
                    ? { id: 'device-1', login: 'ada', deviceName: 'Mac' }
                    : undefined,
            },
            feedback: {
                submit: (login: string, source: string, request: QaapFeedbackRequest) => {
                    if (rateLimited) {
                        throw new QaapFeedbackRateLimitError();
                    }
                    submitted.push({ login, source, request });
                    return { id: 'entry-1', login, source };
                },
            },
        });
        const record = (method: string) => (routePath: string, ...handlers: Handler[]): void => {
            routes.set(`${method} ${routePath}`, handlers);
        };
        endpoint.configure({
            use: (...args: Array<string | Handler>) => uses.push(args.filter((arg): arg is Handler => typeof arg === 'function')),
            get: record('GET'),
            post: record('POST'),
            delete: record('DELETE'),
        } as never);
    });

    beforeEach(() => {
        submitted.length = 0;
        rateLimited = false;
    });

    async function post(headers: Record<string, string>, body: unknown): Promise<FakeResponse> {
        const handlers = routes.get(`POST ${QAAP_HANDOFF_FEEDBACK_PATH}`)!;
        const res = response();
        handlers[handlers.length - 1]({ method: 'POST', originalUrl: QAAP_HANDOFF_FEEDBACK_PATH, headers, body }, res);
        await new Promise(resolve => setImmediate(resolve));
        return res;
    }

    it('registers the feedback path as a POST route of the link side', () => {
        expect(routes.has(`POST ${QAAP_HANDOFF_FEEDBACK_PATH}`)).to.equal(true);
        expect(routes.has(`GET ${QAAP_HANDOFF_FEEDBACK_PATH}`)).to.equal(false);
    });

    it('stores a message from a valid link token under the link login, never a login from the body', async () => {
        const res = await post({ authorization: 'Bearer qaap_lnk_good' }, { kind: 'idea', text: 'Faster starts', login: 'mallory' });
        expect(res.statusCode).to.equal(201);
        expect(submitted).to.deep.equal([{ login: 'ada', source: 'desktop', request: { kind: 'idea', text: 'Faster starts' } }]);
    });

    it('answers 401 with the same message as whoami when the link token is missing or wrong', async () => {
        const attempts: Array<Record<string, string>> = [{}, { authorization: 'Bearer qaap_lnk_wrong' }];
        for (const headers of attempts) {
            const res = await post(headers, { kind: 'idea', text: 'x' });
            expect(res.statusCode).to.equal(401);
            expect(res.body).to.deep.equal({ error: 'Link token required.' });
        }
        expect(submitted).to.have.lengthOf(0);
    });

    it('answers 400 for an invalid message and 429 when the login is over its share', async () => {
        const invalid = await post({ authorization: 'Bearer qaap_lnk_good' }, { kind: 'idea', text: '   ' });
        expect(invalid.statusCode).to.equal(400);
        rateLimited = true;
        const limited = await post({ authorization: 'Bearer qaap_lnk_good' }, { kind: 'idea', text: 'x' });
        expect(limited.statusCode).to.equal(429);
        expect(limited.body).to.have.property('error', 'rate_limited');
    });

    it('lets the feedback body through its own parser instead of the link side 4 kB one', () => {
        // The link side's `app.use` chain: the gate, then the 4 kB JSON parser, which must skip the feedback path.
        const chain = uses.find(handlers => handlers.length === 2);
        expect(chain, 'the link side body chain').to.not.equal(undefined);
        const parseLinkJson = chain![1];
        let nextCalled = 0;
        const req: FakeRequest = { method: 'POST', originalUrl: QAAP_HANDOFF_FEEDBACK_PATH, headers: {} };
        parseLinkJson(req, response(), () => { nextCalled++; });
        expect(nextCalled).to.equal(1);
        expect(req.body).to.equal(undefined);
    });
});
