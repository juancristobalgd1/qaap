// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';
import { inject, injectable, optional } from '@theia/core/shared/inversify';
import { resolveQaapReposRoot, resolveUserReposRoot } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { isQaapMainChat, QAAP_MAIN_CHAT_FOLDER, QAAP_MAIN_CHAT_ORIGIN } from '@theia/qaap-shared-core/lib/common/qaap-main-chat';
import { QaapWorkspaceDirectoryAccess } from '@theia/qaap-shared-core/lib/node/qaap-workspace-directory-access';
import type { QaapAgentConversation } from '../common/qaap-agent-conversation';
import { isQaapAgentDelegationEnabled } from '../common/qaap-agent-delegation-protocol';
import { QaapAgentConversationStore } from './qaap-agent-conversation-store';
import { QaapAgentTaskRunner } from './qaap-agent-task-runner';

/** Kept as the conversation's title, so the first message does not name it. The interface shows its own, translated. */
const TITLE = 'Main chat';

/** Finds or makes the one main chat of a user (see `qaap-main-chat.ts`) and the folder it works in. */
@injectable()
export class QaapMainChatService {

    @inject(QaapAgentConversationStore)
    protected readonly store: QaapAgentConversationStore;

    @inject(QaapAgentTaskRunner)
    protected readonly runner: QaapAgentTaskRunner;

    @inject(QaapWorkspaceDirectoryAccess) @optional()
    protected readonly directoryAccess: QaapWorkspaceDirectoryAccess | undefined;

    /** One at a time per user: two devices opening it together get the same one. */
    protected readonly opening = new Map<string, Promise<QaapAgentConversation>>();

    /** Without threads it would be a chat that can do nothing, so it goes with them (server flag and the user's own switch). */
    isAvailable(ownerLogin: string): boolean {
        return isQaapAgentDelegationEnabled(this.env()) && this.runner.ownerAllowsAgentHelpers(ownerLogin);
    }

    open(ownerLogin: string): Promise<QaapAgentConversation> {
        const key = ownerLogin.trim().toLowerCase();
        const pending = this.opening.get(key);
        if (pending) {
            return pending;
        }
        const opening = this.findOrCreate(ownerLogin).finally(() => this.opening.delete(key));
        this.opening.set(key, opening);
        return opening;
    }

    protected async findOrCreate(ownerLogin: string): Promise<QaapAgentConversation> {
        await this.store.whenReady();
        const existing = this.find(ownerLogin);
        // Made again when it is gone: a turn cannot start in a folder that does not exist.
        const cwd = await this.prepareFolder(ownerLogin);
        if (existing) {
            return existing;
        }
        const created = this.store.create({ cwd, title: TITLE, origin: QAAP_MAIN_CHAT_ORIGIN, taskPullRequestEnabled: false }, ownerLogin);
        this.store.rename(created.id, { title: TITLE });
        return this.store.get(created.id) ?? created;
    }

    /** The oldest one that is not archived: archiving it is how a user starts afresh. */
    protected find(ownerLogin: string): QaapAgentConversation | undefined {
        const login = ownerLogin.trim().toLowerCase();
        const [oldest] = this.store.list(undefined)
            .filter(summary => isQaapMainChat(summary) && !summary.archived
                && this.store.conversations.getOwnerLogin(summary.id)?.trim().toLowerCase() === login)
            .sort((left, right) => left.createdAt - right.createdAt);
        return oldest && this.store.get(oldest.id);
    }

    protected async prepareFolder(ownerLogin: string): Promise<string> {
        const folder = path.join(resolveUserReposRoot(this.reposRoot(), ownerLogin), ...QAAP_MAIN_CHAT_FOLDER);
        if (!fs.existsSync(folder)) {
            await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
            // The sweep that gives the agent its folders ran before this one existed.
            await this.directoryAccess?.grantAgentAccess(ownerLogin, [path.dirname(folder), folder]);
        }
        return folder;
    }

    protected reposRoot(): string {
        return resolveQaapReposRoot();
    }

    protected env(): NodeJS.ProcessEnv {
        return process.env;
    }
}
