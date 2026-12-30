// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import URI from '@theia/core/lib/common/uri';
import { FileStat } from '@theia/filesystem/lib/common/files';
import { QaapWindowTitleRootName, QaapWorkspaceService } from './qaap-workspace-service';
import { rememberQaapWorktreeOrigin } from '../common/qaap-worktree-workspace';
import { QAAP_LAST_WORKSPACE_URI_KEY } from '@theia/qaap-adapters/lib/common/qaap-workspace-url-path';
import { clearPreferDesktopIde, markPreferDesktopIde } from '../common/qaap-mobile-work-surface-preference';

disableImportJSDOM();

const REPO = new URI('file:///workspace/repos/users/alice/acme/shadcn-landing-page');
const README = REPO.resolve('README.md');
/** Another clone of the same owner, for the short address `/acme/web`. */
const WEB = new URI('file:///workspace/repos/users/alice/acme/web');
/** A real folder whose two-segment path is also a short address. */
const SRV = new URI('file:///srv/demo');
/** The backend's most recent workspace: shared by every page of the process. */
const OTHER = new URI('file:///workspace/repos/users/alice/acme/vitesse-lite');

class TestWorkspaceService extends QaapWorkspaceService {
    reloads = 0;
    mostRecent: string[] = [];
    /** The login `/auth/session` answers with (undefined: signed out or unknown). */
    login: string | undefined;
    loginRequests = 0;
    /** What each `/auth/session` request answers; replaced by the tests that need a slow or failing session. */
    answer: () => Promise<string | undefined> = () => Promise.resolve(this.login);

    constructor(open?: FileStat, login?: string) {
        super();
        this._workspace = open;
        this.login = login;
        Object.assign(this, {
            fileService: {
                resolve: async (uri: URI): Promise<FileStat> => {
                    if (uri.isEqual(REPO) || uri.isEqual(WEB) || uri.isEqual(SRV)) {
                        return FileStat.dir(uri);
                    }
                    if (uri.isEqual(README)) {
                        return { resource: README, name: 'README.md', isFile: true, isDirectory: false, isSymbolicLink: false, isReadonly: false };
                    }
                    throw new Error(`not found: ${uri}`);
                },
            },
            server: {
                getMostRecentlyUsedWorkspace: async (): Promise<string> => OTHER.toString(),
                setMostRecentlyUsedWorkspace: async (uri: string): Promise<void> => { this.mostRecent.push(uri); },
            },
            windowService: { reload: (): void => { this.reloads++; } },
        });
        this._ready.resolve();
    }

    defaultWorkspaceUri(): Promise<string | undefined> {
        return this.getDefaultWorkspaceUri();
    }

    /** Makes `stat` the open workspace, as an open from the Work Hub does. */
    setOpenWorkspace(stat: FileStat | undefined): Promise<void> {
        return this.setWorkspace(stat);
    }

    /** What upstream `doInit` does with the default workspace URI. */
    async start(): Promise<void> {
        await this.setWorkspace(await this.toFileStat(await this.getDefaultWorkspaceUri()));
    }

    protected override updateTitle(): void { }

    protected override watchRoots(): Promise<void> {
        return Promise.resolve();
    }

    protected override fetchSignedInLogin(): Promise<string | undefined> {
        this.loginRequests++;
        return this.answer();
    }
}

/** A promise settled by the test, for a session that is still answering. */
function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (error: Error) => void } {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

/** Lets pending promise callbacks and the background login rewrite run. */
function flush(): Promise<void> {
    return new Promise<void>(resolve => setTimeout(resolve, 0));
}

describe('QaapWorkspaceService.openWithoutReload', () => {

    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => disableJSDOM());

    it('opens the project on a page without a workspace in place: roots change, no reload (prod 2026-10-06 hub at /)', async () => {
        const service = new TestWorkspaceService();
        const changes: string[][] = [];
        service.onWorkspaceChanged(roots => changes.push(roots.map(root => root.resource.toString())));

        expect(await service.openWithoutReload(REPO)).to.equal(true);

        expect(service.reloads).to.equal(0);
        expect(service.opened).to.equal(true);
        expect(service.workspace?.resource.toString()).to.equal(REPO.toString());
        expect((await service.roots).map(root => root.resource.toString())).to.deep.equal([REPO.toString()]);
        expect(changes).to.deep.equal([[REPO.toString()]]);
        // F5 restores the same workspace, like after an upstream open.
        expect(decodeURI(window.location.hash)).to.equal(`#${REPO.path.toString()}`);
        expect(service.mostRecent).to.deep.equal([REPO.toString()]);
    });

    it('leaves an open workspace alone: switching workspaces still needs the upstream reload', async () => {
        const other = FileStat.dir(new URI('file:///workspace/repos/users/alice/acme/vitesse-lite'));
        const service = new TestWorkspaceService(other);

        expect(await service.openWithoutReload(REPO)).to.equal(false);

        expect(service.workspace).to.equal(other);
        expect(service.mostRecent).to.deep.equal([]);
    });

    it('refuses a file or a missing folder so the caller falls back to the regular open', async () => {
        const service = new TestWorkspaceService();

        expect(await service.openWithoutReload(README)).to.equal(false);
        expect(await service.openWithoutReload(REPO.resolve('missing'))).to.equal(false);

        expect(service.opened).to.equal(false);
        expect(service.reloads).to.equal(0);
    });
});

describe('QaapWorkspaceService with a task worktree open', () => {

    const WORKTREE = new URI('file:///tmp/qaap-worktrees/alice/e4f97671');

    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        window.sessionStorage.clear();
    });

    afterEach(() => disableJSDOM());

    it('leaves its repository, never the worktree, as the most recent workspace other pages restore', () => {
        rememberQaapWorktreeOrigin(WORKTREE.path.toString(), REPO.path.toString());
        const service = new TestWorkspaceService(FileStat.dir(WORKTREE));
        service.onStop();
        expect(service.mostRecent).to.deep.equal([REPO.toString()]);
    });

    it('records nothing when the repository is unknown', () => {
        const service = new TestWorkspaceService(FileStat.dir(WORKTREE));
        service.onStop();
        expect(service.mostRecent).to.deep.equal([]);
    });
});

describe('QaapWorkspaceService default workspace', () => {

    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
    });

    afterEach(() => {
        clearPreferDesktopIde();
        disableJSDOM();
    });

    it('a desktop Work Hub at / starts without the backend\'s most recent workspace, and leaves it to other pages', async () => {
        // Prod 2026-10-06: with that implicit workspace the IDE tab on another project reloaded.
        const service = new TestWorkspaceService();
        expect(await service.defaultWorkspaceUri()).to.equal(undefined);
        await service.start();
        expect(service.opened).to.equal(false);
        expect(service.mostRecent).to.deep.equal([]);

        expect(await service.openWithoutReload(REPO)).to.equal(true);
        expect(service.reloads).to.equal(0);
    });

    it('F5 after the IDE opened keeps its workspace from the hash', async () => {
        window.location.hash = REPO.path.toString();
        const service = new TestWorkspaceService();
        expect(await service.defaultWorkspaceUri()).to.equal(REPO.toString());
    });

    it('keeps the most recent workspace for the desktop IDE surface', async () => {
        markPreferDesktopIde();
        const service = new TestWorkspaceService();
        expect(await service.defaultWorkspaceUri()).to.equal(OTHER.toString());
    });

    it('keeps the most recent workspace on mobile', async () => {
        window.matchMedia = (query: string) => ({ matches: true, media: query } as MediaQueryList);
        const service = new TestWorkspaceService();
        expect(await service.defaultWorkspaceUri()).to.equal(OTHER.toString());
    });
});

describe('QaapWorkspaceService unload hooks', () => {
    let disableJSDOM: () => void;
    before(() => { disableJSDOM = enableJSDOM(); });
    after(() => disableJSDOM());

    it('never vetoes a reload in a browser, even one built on Electron (user agent says "Electron")', async () => {
        const originalUserAgent = navigator.userAgent;
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: `${originalUserAgent} Electron/44.1` });
        try {
            const service = new TestWorkspaceService(FileStat.dir(REPO));
            expect(service.onWillStop()).to.equal(undefined);
            service.onStop();
            expect(service.mostRecent).to.deep.equal([REPO.toString()]);
        } finally {
            Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
        }
    });

    it('keeps the upstream unload action in the real desktop shell (preload exposes electronTheiaCore)', async () => {
        const originalUserAgent = navigator.userAgent;
        Object.defineProperty(navigator, 'userAgent', { configurable: true, value: `${originalUserAgent} Electron/44.1` });
        (window as { electronTheiaCore?: unknown }).electronTheiaCore = {};
        try {
            const service = new TestWorkspaceService(FileStat.dir(REPO));
            expect(service.onWillStop()?.reason).to.equal('Set workspace root as most recently used');
        } finally {
            delete (window as { electronTheiaCore?: unknown }).electronTheiaCore;
            Object.defineProperty(navigator, 'userAgent', { configurable: true, value: originalUserAgent });
        }
    });
});

describe('QaapWorkspaceService short project addresses', () => {

    const LONG_WEB = WEB.path.toString();

    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        window.location.hash = '';
        window.localStorage.clear();
    });

    afterEach(() => {
        window.location.hash = '';
        window.localStorage.clear();
        disableJSDOM();
    });

    it('writes the short address of the signed-in user\'s own clone once the login answers', async () => {
        const service = new TestWorkspaceService(undefined, 'alice');
        expect(await service.openWithoutReload(WEB)).to.equal(true);
        await flush();
        expect(window.location.hash).to.equal('#/acme/web');
    });

    it('keeps the long address of another login\'s clone', async () => {
        const service = new TestWorkspaceService(undefined, 'bob');
        expect(await service.openWithoutReload(WEB)).to.equal(true);
        await flush();
        expect(decodeURI(window.location.hash)).to.equal(`#${LONG_WEB}`);
    });

    it('keeps the long address when the login is unknown', async () => {
        const service = new TestWorkspaceService(undefined, undefined);
        expect(await service.openWithoutReload(WEB)).to.equal(true);
        await flush();
        expect(decodeURI(window.location.hash)).to.equal(`#${LONG_WEB}`);
    });

    it('asks no session for a local path', async () => {
        const service = new TestWorkspaceService(undefined, 'alice');
        const local = FileStat.dir(new URI('file:///Users/jc/.qaap/workspaces/users/_dev/acme/web'));
        await service.setOpenWorkspace(local);
        await flush();
        expect(service.opened).to.equal(true);
        expect(service.loginRequests).to.equal(0);
        expect(window.location.hash).to.equal('#/Users/jc/.qaap/workspaces/users/_dev/acme/web');
    });

    it('resolves a short address to the signed-in user\'s clone', async () => {
        window.location.hash = '#/acme/web';
        const service = new TestWorkspaceService(undefined, 'alice');
        expect(await service.defaultWorkspaceUri()).to.equal(WEB.toString());
    });

    it('falls back to the literal folder when it exists', async () => {
        window.location.hash = '#/srv/demo';
        const service = new TestWorkspaceService(undefined, 'alice');
        expect(await service.defaultWorkspaceUri()).to.equal(SRV.toString());
    });

    it('opens no workspace for a short address that names no folder, instead of the most recent one', async () => {
        window.location.hash = '#/acme/nothing-here';
        const service = new TestWorkspaceService(undefined, 'alice');
        await service.start();
        expect(service.opened).to.equal(false);
        expect(service.workspace).to.equal(undefined);
    });

    it('F5 on a short address waits for a slow session and opens its clone, never the most recent workspace', async () => {
        window.location.hash = '#/acme/web';
        const session = deferred<string | undefined>();
        const service = new TestWorkspaceService();
        service.answer = () => session.promise;
        const starting = service.start();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(service.opened).to.equal(false, 'still waiting for the session');
        session.resolve('alice');
        await starting;
        expect(service.workspace?.resource.toString()).to.equal(WEB.toString());
        expect(service.mostRecent).to.not.include(OTHER.toString());
    });

    it('F5 on a short address opens the remembered clone without any session request', async () => {
        window.localStorage.setItem(QAAP_LAST_WORKSPACE_URI_KEY, WEB.toString());
        window.location.hash = '#/acme/web';
        const service = new TestWorkspaceService(undefined, 'alice');
        await service.start();
        await flush();
        expect(service.workspace?.resource.toString()).to.equal(WEB.toString());
        expect(service.loginRequests).to.equal(0);
        expect(window.location.hash).to.equal('#/acme/web');
    });

    it('ignores a remembered workspace of another repository', async () => {
        window.localStorage.setItem(QAAP_LAST_WORKSPACE_URI_KEY, REPO.toString());
        window.location.hash = '#/acme/web';
        const service = new TestWorkspaceService(undefined, 'alice');
        await service.start();
        expect(service.workspace?.resource.toString()).to.equal(WEB.toString());
        expect(service.loginRequests).to.equal(1);
    });

    it('retries a session request that failed once, before giving up', async () => {
        let calls = 0;
        window.location.hash = '#/acme/web';
        const service = new TestWorkspaceService();
        service.answer = () => {
            calls++;
            return calls === 1 ? Promise.reject(new Error('cold tenant')) : Promise.resolve('alice');
        };
        await service.start();
        expect(service.workspace?.resource.toString()).to.equal(WEB.toString());
        expect(service.loginRequests).to.equal(2);
    });

    it('gives up after two failed session requests and opens no workspace', async () => {
        window.location.hash = '#/acme/web';
        const service = new TestWorkspaceService();
        service.answer = () => Promise.reject(new Error('down'));
        await service.start();
        expect(service.opened).to.equal(false);
        expect(service.loginRequests).to.equal(2);
        expect(window.location.hash).to.equal('#/acme/web', 'the link stays, so a reload tries again');
        expect(service.mostRecent).to.deep.equal([], 'other pages keep their most recent workspace');
    });

    it('drops a short address whose repository the signed-in user does not have', async () => {
        window.location.hash = '#/acme/gone';
        const service = new TestWorkspaceService(undefined, 'alice');
        await service.start();
        expect(service.opened).to.equal(false);
        expect(window.location.hash).to.equal('');
        expect(service.mostRecent).to.deep.equal([]);
    });

    it('F5 on a short address with a failing session and a remembered clone keeps the short address', async () => {
        window.localStorage.setItem(QAAP_LAST_WORKSPACE_URI_KEY, WEB.toString());
        window.location.hash = '#/acme/web';
        const service = new TestWorkspaceService();
        service.answer = () => Promise.reject(new Error('down'));
        await service.start();
        await flush();
        expect(service.workspace?.resource.toString()).to.equal(WEB.toString());
        expect(window.location.hash).to.equal('#/acme/web');
    });

    it('opening a project does not wait for a pending session; the address turns short with the same history length', async () => {
        const session = deferred<string | undefined>();
        const service = new TestWorkspaceService();
        service.answer = () => session.promise;
        expect(await service.openWithoutReload(WEB)).to.equal(true);
        expect(service.opened).to.equal(true);
        const length = window.history.length;
        session.resolve('alice');
        await flush();
        expect(window.location.hash).to.equal('#/acme/web');
        expect(window.history.length).to.equal(length);
    });

    it('a late login changes nothing once the user navigated to another address', async () => {
        const session = deferred<string | undefined>();
        const service = new TestWorkspaceService();
        service.answer = () => session.promise;
        await service.openWithoutReload(WEB);
        window.location.hash = '#/acme/other';
        session.resolve('alice');
        await flush();
        expect(window.location.hash).to.equal('#/acme/other');
    });

    it('a late login rewrites only the workspace still open', async () => {
        const session = deferred<string | undefined>();
        const service = new TestWorkspaceService();
        service.answer = () => session.promise;
        await service.openWithoutReload(WEB);
        await service.setOpenWorkspace(FileStat.dir(REPO));
        session.resolve('alice');
        await flush();
        expect(window.location.hash).to.equal('#/acme/shadcn-landing-page');
    });

    it('ends an old long link on its short address without adding a history entry', async () => {
        window.location.hash = `#${LONG_WEB}`;
        const before = window.history.length;
        const service = new TestWorkspaceService(undefined, 'alice');
        await service.start();
        await flush();
        expect(service.opened).to.equal(true);
        expect(window.location.hash).to.equal('#/acme/web');
        expect(window.history.length).to.equal(before);
    });
});

describe('QaapWindowTitleRootName', () => {
    it('names the window after the pinned project folder', () => {
        expect(QaapWindowTitleRootName.fromHubProjectRoot(new URI('file:///workspace/repos/users/alice/acme/vyyq'))).to.equal('vyyq');
    });

    it('names no project when nothing is pinned', () => {
        expect(QaapWindowTitleRootName.fromHubProjectRoot(undefined)).to.be.undefined;
    });

    it('names no project for a filesystem root without a folder name', () => {
        expect(QaapWindowTitleRootName.fromHubProjectRoot(new URI('file:///'))).to.be.undefined;
    });
});

describe('QaapWorkspaceService window title with a pinned Work Hub project', () => {
    function titleService(): { updates: Record<string, string | undefined>[]; service: QaapWorkspaceService } {
        const service = new QaapWorkspaceService();
        const updates: Record<string, string | undefined>[] = [];
        Object.assign(service, { windowTitleService: { update: (parts: Record<string, string | undefined>) => updates.push(parts) } });
        return { updates, service };
    }

    it('overrides rootName with the pinned project and restores the workspace name when released', () => {
        const { updates, service } = titleService();
        service.setHubProjectRoot(new URI('file:///workspace/repos/users/alice/acme/vyyq'));
        expect(updates[updates.length - 1]).to.deep.include({ rootName: 'vyyq' });
        service.setHubProjectRoot(undefined);
        expect(updates[updates.length - 1]).to.have.property('rootName', undefined);
    });
});
