// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { Deferred } from '@theia/core/lib/common/promise-util';
import { QaapHostedWorkspaceServer } from './qaap-hosted-workspace-server';

const ALICE_REPO = 'file:///workspace/repos/users/alice/acme/shadcn-landing-page';
const BOB_REPO = 'file:///workspace/repos/users/bob/acme/vitesse-lite';

class TestWorkspaceServer extends QaapHostedWorkspaceServer {
    login: string | undefined = 'alice';
    recents: string[] = [];

    constructor(mostRecent: string | undefined) {
        super();
        this.root = new Deferred();
        this.root.resolve(mostRecent);
        Object.assign(this, {
            connections: { getCurrentLogin: (): string | undefined => this.login },
            auth: {
                isSkipAuthEnabled: (): boolean => false,
                loginOwnsWorkspacePath: (login: string, fsPath: string): boolean => fsPath.startsWith(`/workspace/repos/users/${login}/`),
            },
        });
    }

    override async getRecentWorkspaces(): Promise<string[]> {
        return this.recents;
    }
}

describe('QaapHostedWorkspaceServer.getMostRecentlyUsedWorkspace', () => {

    it("returns the asking login's own repository", async () => {
        const server = new TestWorkspaceServer(ALICE_REPO);
        expect(await server.getMostRecentlyUsedWorkspace()).to.equal(ALICE_REPO);
    });

    it("never hands out another login's repository; falls back to the login's own most recent one", async () => {
        const server = new TestWorkspaceServer(BOB_REPO);
        server.recents = [ALICE_REPO];
        expect(await server.getMostRecentlyUsedWorkspace()).to.equal(ALICE_REPO);
        server.recents = [];
        expect(await server.getMostRecentlyUsedWorkspace()).to.equal(undefined);
    });

    describe('onStart', () => {
        class CleanupWorkspaceServer extends QaapHostedWorkspaceServer {
            cleanupCalls = 0;
            cleanupFactory: () => Promise<void> = () => Promise.resolve();

            protected override removeOldUntitledWorkspaces(): Promise<void> {
                this.cleanupCalls++;
                return this.cleanupFactory();
            }
        }

        let savedWarn: typeof console.warn;
        beforeEach(() => {
            savedWarn = console.warn;
        });
        afterEach(() => {
            console.warn = savedWarn;
        });

        it('resolves before the untitled-workspace cleanup finishes, and still starts the cleanup', async () => {
            const server = new CleanupWorkspaceServer();
            let finish: () => void = () => undefined;
            const cleanup = new Promise<void>(resolve => { finish = resolve; });
            let cleanupDone = false;
            server.cleanupFactory = () => cleanup.then(() => { cleanupDone = true; });

            await server.onStart();
            expect(server.cleanupCalls).to.equal(1);
            expect(cleanupDone).to.equal(false);

            finish();
            await cleanup;
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(cleanupDone).to.equal(true);
        });

        it('logs a failing cleanup instead of rejecting onStart', async () => {
            const server = new CleanupWorkspaceServer();
            server.cleanupFactory = () => Promise.reject(new Error('boom'));
            const warnings: string[] = [];
            console.warn = (...args: unknown[]): void => { warnings.push(args.map(String).join(' ')); };

            await server.onStart();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(warnings).to.have.length(1);
            expect(warnings[0]).to.contain('boom');
        });
    });

    it('never suggests the workspace container', async () => {
        const server = new TestWorkspaceServer('file:///workspace');
        expect(await server.getMostRecentlyUsedWorkspace()).to.equal(undefined);
    });

    it('keeps the explicit "no workspace" signal', async () => {
        const server = new TestWorkspaceServer('');
        server.recents = [ALICE_REPO];
        expect(await server.getMostRecentlyUsedWorkspace()).to.equal('');
    });
});

describe('QaapHostedWorkspaceServer.removeRecentWorkspacesOf', () => {

    // A removed clone is gone from disk, so upstream already hides it from getRecentWorkspaces; the
    // stored entry must still go, or it lists the project again if the folder ever reappears.
    it("rewrites the login's stored recent workspaces, as that login, without the selected ones", async () => {
        const server = new TestWorkspaceServer(undefined);
        let storedFor: string | undefined;
        let written: string[] | undefined;
        Object.assign(server, {
            connections: {
                getCurrentLogin: (): string | undefined => server.login,
                runWithLogin: async (login: string, fn: () => Promise<void>): Promise<void> => {
                    server.login = login;
                    await fn();
                },
            },
            readRecentWorkspacePathsFromUserHome: async () => {
                storedFor = server.login;
                return { recentRoots: [ALICE_REPO, 'file:///workspace/repos/users/alice/acme/blog'] };
            },
            writeToUserHome: async (data: { recentRoots: string[] }) => {
                written = data.recentRoots;
            },
        });
        server.login = undefined;

        await server.removeRecentWorkspacesOf('alice', uri => uri === ALICE_REPO);

        expect(storedFor).to.equal('alice');
        expect(written).to.deep.equal(['file:///workspace/repos/users/alice/acme/blog']);
    });
});
