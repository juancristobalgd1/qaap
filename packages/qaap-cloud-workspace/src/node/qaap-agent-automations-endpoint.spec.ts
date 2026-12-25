// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as path from 'path';
import type { Application, Request, Response } from '@theia/core/shared/express';
import {
    QAAP_AGENT_AUTOMATIONS_API_PATH,
    QAAP_AGENT_AUTOMATIONS_MAX_ROUTINES_PER_OWNER,
} from '@theia/qaap-shared-core/lib/common/qaap-agent-automations-protocol';
import type { QaapCreateWorkHubRoutineBody, QaapWorkHubRoutine } from '@theia/qaap-shared-core/lib/common/qaap-work-hub-routine';
import { QAAP_AGENT_DELEGATION_TOKEN_HEADER } from '../common/qaap-agent-delegation-protocol';
import type { QaapAgentTask } from '../common/qaap-agent-task';
import { resolveQaiqControlRequestAutoDecision } from '../common/qaap-qaiq-control-auto-response';
import { QaapAgentAutomationsEndpoint } from './qaap-agent-automations-endpoint';
import { buildQaapAgentMcpGuidance, QAAP_AGENT_AUTOMATIONS_GUIDANCE } from './qaap-agent-delegation-launch';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';
import { QaapToolGateService, type QaapToolGateEvaluationEnv } from './qaap-tool-gate-service';
import { QaapToolGateTokenService } from './qaap-tool-gate-token-service';
import type { QaapWorkHubRoutineStore } from './qaap-work-hub-routine-store';

class TestAutomationsEndpoint extends QaapAgentAutomationsEndpoint {
    envValues: NodeJS.ProcessEnv = {};
    protected override env(): NodeJS.ProcessEnv {
        return this.envValues;
    }
}

class InMemoryRoutineStore {
    routines: QaapWorkHubRoutine[] = [];
    list(): QaapWorkHubRoutine[] {
        return [...this.routines];
    }
    create(body: QaapCreateWorkHubRoutineBody, ownerLogin?: string): QaapWorkHubRoutine {
        const now = Date.now();
        const routine: QaapWorkHubRoutine = {
            id: `r-${this.routines.length + 1}`,
            ...(ownerLogin ? { ownerLogin } : {}),
            title: body.title.trim(),
            prompt: body.prompt.trim(),
            cwd: body.cwd.trim(),
            trigger: body.trigger ?? 'cron',
            intervalHours: body.intervalHours ?? 24,
            cronExpression: body.cronExpression,
            timezone: body.timezone,
            oneShot: body.oneShot === true,
            enabled: body.enabled !== false,
            autoApprove: body.autoApprove !== false,
            createdAt: now,
            updatedAt: now,
            scheduledFrom: now,
        };
        this.routines.push(routine);
        return routine;
    }
}

type RouteHandler = (req: Request, res: Response) => void;

function mount(endpoint: QaapAgentAutomationsEndpoint): Map<string, RouteHandler> {
    const routes = new Map<string, RouteHandler>();
    const app = {
        post: (route: string, ...handlers: RouteHandler[]) => {
            routes.set(route, handlers[handlers.length - 1]);
        },
    } as unknown as Application;
    endpoint.configure(app);
    return routes;
}

function invoke(handler: RouteHandler, token: string | undefined, body: unknown): { status: number; body: unknown } {
    let status = 200;
    let payload: unknown;
    const req = {
        body,
        header: (name: string) => name.toLowerCase() === QAAP_AGENT_DELEGATION_TOKEN_HEADER ? token : undefined,
    } as unknown as Request;
    const res = {
        status(code: number) { status = code; return this; },
        json(value: unknown) { payload = value; return this; },
    } as unknown as Response;
    handler(req, res);
    return { status, body: payload };
}

describe('QaapAgentAutomationsEndpoint & wiring', () => {
    // html_render (toolset `visual`) is on by default and would join these exact toolset lists; it has its own spec.
    before(() => { process.env.QAAP_AGENT_VISUAL_TOOLS = '0'; });
    after(() => { delete process.env.QAAP_AGENT_VISUAL_TOOLS; });

    it('creates and lists scheduled tasks scoped to the token owner and workspace', () => {
        const tokens = new QaapToolGateTokenService();
        const store = new InMemoryRoutineStore();
        const endpoint = new TestAutomationsEndpoint();
        Object.assign(endpoint, { tokens, store });
        const routes = mount(endpoint);
        const createRoute = routes.get(`${QAAP_AGENT_AUTOMATIONS_API_PATH}/create`)!;
        const listRoute = routes.get(`${QAAP_AGENT_AUTOMATIONS_API_PATH}/list`)!;

        const alice = tokens.issueAgentMcp('t-alice', 'alice', '/repos/alice/app', ['automations'])!;
        const bob = tokens.issueAgentMcp('t-bob', 'bob', '/repos/bob/app', ['automations'])!;

        const created = invoke(createRoute, alice.token, {
            title: 'Morning brief',
            prompt: 'Summarize open PRs.',
            cronExpression: '0 9 * * 1-5',
            timezone: 'Europe/Madrid',
        });
        expect(created.status).to.equal(201);
        expect(created.body).to.include({
            title: 'Morning brief',
            // The trust root is resolved to an absolute native path (drive letter on Windows).
            cwd: path.resolve('/repos/alice/app'),
            trigger: 'cron',
            cronExpression: '0 9 * * 1-5',
            timezone: 'Europe/Madrid',
            enabled: true,
        });
        expect(store.routines[0].ownerLogin).to.equal('alice');

        const aliceList = invoke(listRoute, alice.token, {});
        expect(aliceList.status).to.equal(200);
        expect((aliceList.body as { routines: unknown[] }).routines).to.have.length(1);

        const bobList = invoke(listRoute, bob.token, {});
        expect(bobList.status).to.equal(200);
        expect((bobList.body as { routines: unknown[] }).routines).to.have.length(0);
    });

    it('rejects tokens without automations scope, foreign tenant tokens, unknown fields, and per-owner cap', () => {
        const tokens = new QaapToolGateTokenService();
        const store = new InMemoryRoutineStore();
        const endpoint = new TestAutomationsEndpoint();
        Object.assign(endpoint, { tokens, store });
        const createRoute = mount(endpoint).get(`${QAAP_AGENT_AUTOMATIONS_API_PATH}/create`)!;

        expect(invoke(createRoute, undefined, { title: 'x', prompt: 'y', cronExpression: '0 9 * * *' }).status).to.equal(401);

        const previewOnly = tokens.issueAgentMcp('t-preview', 'alice', '/repos/alice/app', ['preview'])!;
        expect(invoke(createRoute, previewOnly.token, { title: 'x', prompt: 'y', cronExpression: '0 9 * * *' }).status).to.equal(403);

        const alice = tokens.issueAgentMcp('t-alice', 'alice', '/repos/alice/app', ['automations'])!;
        expect(invoke(createRoute, alice.token, { title: 'x', prompt: 'y', cronExpression: '0 9 * * *', cwd: '/etc' }).status).to.equal(400);

        endpoint.envValues = { QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'bob' };
        expect(invoke(createRoute, alice.token, { title: 'x', prompt: 'y', cronExpression: '0 9 * * *' }).status).to.equal(403);

        endpoint.envValues = { QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'alice' };
        for (let i = 0; i < QAAP_AGENT_AUTOMATIONS_MAX_ROUTINES_PER_OWNER; i++) {
            store.create({ title: `T${i}`, prompt: 'p', cwd: '/repos/alice/app', trigger: 'manual' }, 'alice');
        }
        expect(invoke(createRoute, alice.token, { title: 'One too many', prompt: 'p', trigger: 'manual' }).status).to.equal(429);
    });

    it('grants the automations toolset only to attended writable human turns', () => {
        const tokens = new QaapToolGateTokenService();
        const store = new InMemoryRoutineStore() as unknown as QaapWorkHubRoutineStore;
        const instance = Object.create(QaapAgentTaskRunner.prototype) as QaapAgentTaskRunner;
        Object.assign(instance, {
            helperApiUrl: 'http://127.0.0.1:4873/qaap/api/agent-tasks',
            toolGateTokens: tokens,
            routineStore: store,
            tenantSpawn: { agentSandboxFor: () => undefined },
        });
        const makeTask = (extra: Partial<QaapAgentTask> = {}): QaapAgentTask => ({
            id: `task-${Math.random().toString(36).slice(2)}`,
            cwd: '/w',
            ownerLogin: 'alice',
            agentId: 'claude',
            command: 'claude -p',
            ...extra,
        }) as QaapAgentTask;

        const attended = instance.applyAgentDelegationEnv({}, makeTask({ startedByPerson: true }));
        expect(attended?.toolsets).to.deep.equal(['automations']);
        expect(tokens.authorize(attended?.token, 'automations').ok).to.equal(true);
        expect(tokens.authorize(attended?.token, 'delegate').ok).to.equal(false);
        expect(buildQaapAgentMcpGuidance(attended?.toolsets)).to.equal(QAAP_AGENT_AUTOMATIONS_GUIDANCE);

        expect(instance.applyAgentDelegationEnv({}, makeTask({ startedByPerson: undefined }))).to.equal(undefined);
        expect(instance.applyAgentDelegationEnv({}, makeTask({ startedByPerson: true, delegationRole: 'child' }))).to.equal(undefined);
        expect(instance.applyAgentDelegationEnv({}, makeTask({ startedByPerson: true, readOnlyWorkspace: true }))).to.equal(undefined);
    });

    it('auto-allows automations tools for the task server only and denies read-only or foreign server calls', async () => {
        const SERVER = 'qaaq_0123456789abcdef';
        const gate = new QaapToolGateService();
        const baseEnv = (extra: Partial<QaapToolGateEvaluationEnv> = {}): QaapToolGateEvaluationEnv => ({
            taskId: 't1',
            owner: 'alice',
            workspace: '/w',
            autoApprove: false,
            readOnlyWorkspace: false,
            askTtlSec: 0,
            delegationServer: SERVER,
            ask: async () => 'reject',
            ...extra,
        });
        const call = (rawToolName: string) => ({
            harness: 'codex' as const,
            agentId: 'codex',
            toolKind: 'other' as const,
            rawToolName,
            input: {},
            cwd: '/w',
        });

        expect((await gate.evaluate(call(`mcp__${SERVER}__qaaq_create_scheduled_task`), baseEnv())).kind).to.equal('allow');
        expect((await gate.evaluate(call(`mcp__${SERVER}__qaaq_create_scheduled_task`), baseEnv({ readOnlyWorkspace: true }))).kind).to.equal('deny');
        expect((await gate.evaluate(call('mcp__qaaq_ffffffffffffffff__qaaq_create_scheduled_task'), baseEnv())).kind).to.equal('deny');
        expect(resolveQaiqControlRequestAutoDecision('claude -p', false, {
            requestId: 'r1',
            toolName: `mcp__${SERVER}__qaaq_create_scheduled_task`,
            toolInput: {},
        }, { delegationServer: SERVER }).action).to.equal('allow');
    });
});
