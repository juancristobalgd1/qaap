// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expect } from 'chai';
import type { Application, Request, Response } from '@theia/core/shared/express';
import { isQaapMainChatFolder, QAAP_MAIN_CHAT_API_PATH } from '@theia/qaap-shared-core/lib/common/qaap-main-chat';
import type { QaapAgentConversation, QaapCreateAgentConversationRequest } from '../common/qaap-agent-conversation';
import type { QaapCreateAgentTaskRequest } from '../common/qaap-agent-task';
import { QaapAgentToolPlanner } from '../common/qaap-agent-tool-plan';
import { withMainChatRole } from './qaap-agent-conversation-store-tool-pills2';
import { QaapMainChatEndpoint } from './qaap-main-chat-endpoint';
import { QaapMainChatService } from './qaap-main-chat-service';

class TestService extends QaapMainChatService {
    readonly conversations = new Map<string, QaapAgentConversation>();
    readonly granted: string[][] = [];
    helpers = true;
    flag = '1';

    constructor(readonly root: string) {
        super();
        const map = Object.assign(this.conversations, { getOwnerLogin: (id: string) => this.conversations.get(id)?.ownerLogin });
        Object.assign(this, {
            store: {
                conversations: map,
                whenReady: async () => undefined,
                list: () => [...map.values()],
                get: (id: string) => map.get(id),
                rename: () => undefined,
                create: (request: QaapCreateAgentConversationRequest, ownerLogin: string) => {
                    const created = { ...request, id: `c${map.size}`, ownerLogin, createdAt: map.size, messages: [] } as unknown as QaapAgentConversation;
                    map.set(created.id, created);
                    return created;
                },
            },
            runner: { ownerAllowsAgentHelpers: () => this.helpers },
            directoryAccess: { grantAgentAccess: async (_login: string, directories: string[]) => { this.granted.push(directories); } },
        });
    }

    protected override reposRoot(): string {
        return this.root;
    }

    protected override env(): NodeJS.ProcessEnv {
        return { QAAP_AGENT_DELEGATION: this.flag };
    }
}

describe('Main chat', () => {

    let root: string;
    let service: TestService;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-main-chat-'));
        service = new TestService(root);
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('is one per user, also when two devices open it at once, in a folder of its own the agent can use', async () => {
        const [first, second] = await Promise.all([service.open('ana'), service.open('Ana')]);
        expect(second.id).to.equal(first.id);
        expect((await service.open('ana')).id).to.equal(first.id);
        expect(first).to.include({ origin: 'main-chat', title: 'Main chat', taskPullRequestEnabled: false });
        const folder = path.join(root, 'users', 'ana', '.qaaq', 'main-chat');
        expect(first.cwd).to.equal(folder);
        expect(isQaapMainChatFolder(first.cwd)).to.equal(true);
        expect(fs.statSync(folder).isDirectory()).to.equal(true);
        expect(service.granted).to.deep.equal([[path.dirname(folder), folder]]);
        expect((await service.open('bob')).id).to.not.equal(first.id);
    });

    it('starts afresh once archived, and makes its folder again when it is gone', async () => {
        const first = await service.open('ana');
        fs.rmSync(first.cwd, { recursive: true });
        expect((await service.open('ana')).id).to.equal(first.id);
        expect(fs.existsSync(first.cwd)).to.equal(true);
        service.conversations.set(first.id, { ...first, archived: true });
        expect((await service.open('ana')).id).to.not.equal(first.id);
    });

    it('goes with the threads: off without the server flag or when the user turned the helpers off', () => {
        expect(service.isAvailable('ana')).to.equal(true);
        service.helpers = false;
        expect(service.isAvailable('ana')).to.equal(false);
        service.helpers = true;
        service.flag = '0';
        expect(service.isAvailable('ana')).to.equal(false);
    });

    it('is opened for the user of the session only', async () => {
        let login: string | undefined;
        const endpoint = new QaapMainChatEndpoint();
        Object.assign(endpoint, { mainChat: service, auth: { authenticate: () => ({}), resolveUserLogin: () => login } });
        const call = (method: 'get' | 'post'): Promise<{ status: number; body: { ownerLogin?: string; available?: boolean } }> => {
            const routes = new Map<string, (req: Request, res: Response) => void>();
            const add = (name: string) => (route: string, handler: (req: Request, res: Response) => void) => routes.set(`${name} ${route}`, handler);
            endpoint.configure({ get: add('get'), post: add('post') } as unknown as Application);
            return new Promise(resolve => {
                let status = 200;
                const res = { status: (code: number) => { status = code; return res; }, json: (body: object) => resolve({ status, body }) };
                routes.get(`${method} ${QAAP_MAIN_CHAT_API_PATH}`)!({ body: { ownerLogin: 'bob' } } as Request, res as unknown as Response);
            });
        };
        expect((await call('get')).status).to.equal(401);
        expect((await call('post')).status).to.equal(401);
        login = 'ana';
        expect((await call('get')).body).to.deep.equal({ available: true });
        expect((await call('post')).body.ownerLogin).to.equal('ana');
        service.flag = '0';
        expect((await call('get')).body).to.deep.equal({ available: false });
        expect((await call('post')).status).to.equal(404);
    });

    it('is told its job on every turn, with the threads tools at hand; other chats are not', () => {
        const request = { prompt: 'hi' } as QaapCreateAgentTaskRequest;
        expect(withMainChatRole({ origin: 'main-chat' } as QaapAgentConversation, request).prompt).to.match(/^hi\n\n\[Qaap main chat\]\n.*qaaq_thread_start/);
        expect(withMainChatRole({} as QaapAgentConversation, request)).to.equal(request);
        expect(QaapAgentToolPlanner.shared.plan({ userQuery: 'hello', mainChat: true }).hot).to.include('threads');
        expect(QaapAgentToolPlanner.shared.plan({ userQuery: 'hello' }).hot).to.not.include('threads');
    });
});
