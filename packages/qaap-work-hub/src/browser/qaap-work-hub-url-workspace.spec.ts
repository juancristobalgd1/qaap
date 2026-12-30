// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    QAAP_WORK_HUB_LAST_URL_WORKSPACE_KEY,
    captureQaapExplicitUrlWorkspacePath,
    findQaapProjectForUrlWorkspace,
    rememberQaapUrlWorkspacePath,
    resolveQaapUrlWorkspaceHashChange,
    parseQaapUrlWorkspacePath,
    resolveQaapExplicitUrlWorkspacePath,
    shouldFollowQaapUrlWorkspaceChange,
    shouldRestoreConversationForUrlWorkspace,
} from './qaap-work-hub-url-workspace';

class MemoryStorage {
    readonly values = new Map<string, string>();
    getItem(key: string): string | null { return this.values.has(key) ? this.values.get(key)! : null; } // eslint-disable-line no-null/no-null
    setItem(key: string, value: string): void { this.values.set(key, value); }
    removeItem(key: string): void { this.values.delete(key); }
    get length(): number { return this.values.size; }
    clear(): void { this.values.clear(); }
    key(index: number): string | null { return [...this.values.keys()][index] ?? null; } // eslint-disable-line no-null/no-null
}

const fakeWindow = (hash: string, storage: MemoryStorage): Window =>
    ({ location: { hash }, sessionStorage: storage }) as unknown as Window;

describe('Work Hub URL workspace selection', () => {
    const sandbox = '/workspace/repos/users/me/me/qaaq-tasks-sandbox';

    it('parses the workspace path of the URL fragment', () => {
        expect(parseQaapUrlWorkspacePath(`#${sandbox}`)).to.equal(sandbox);
        expect(parseQaapUrlWorkspacePath(`#${sandbox}/`)).to.equal(sandbox);
        expect(parseQaapUrlWorkspacePath('#/workspace/repos/my%20repo')).to.equal('/workspace/repos/my repo');
        expect(parseQaapUrlWorkspacePath('')).to.equal(undefined);
        expect(parseQaapUrlWorkspacePath('#')).to.equal(undefined);
        expect(parseQaapUrlWorkspacePath('#!empty')).to.equal(undefined);
        expect(parseQaapUrlWorkspacePath('#messages-42')).to.equal(undefined, 'a non-path fragment names no workspace');
        expect(parseQaapUrlWorkspacePath('#/bad%E0%A4%A')).to.equal(undefined);
    });

    it('treats a fragment as explicit only when this tab has not already seen it', () => {
        expect(resolveQaapExplicitUrlWorkspacePath(sandbox, undefined)).to.equal(sandbox, 'fresh tab / new URL');
        expect(resolveQaapExplicitUrlWorkspacePath(sandbox, '/workspace/repos/users/me/me/qa-local-access-4')).to.equal(sandbox);
        expect(resolveQaapExplicitUrlWorkspacePath(sandbox, sandbox)).to.equal(undefined, 'plain reload of the same URL');
        expect(resolveQaapExplicitUrlWorkspacePath(undefined, sandbox)).to.equal(undefined, 'no workspace in the URL');
    });

    it('captures once per window and leaves the fragment unremembered until its project is selected', () => {
        const storage = new MemoryStorage();
        storage.setItem(QAAP_WORK_HUB_LAST_URL_WORKSPACE_KEY, '/workspace/repos/users/me/me/qa-local-access-4');
        const navigated = fakeWindow(`#${sandbox}`, storage);
        expect(captureQaapExplicitUrlWorkspacePath(navigated)).to.equal(sandbox);
        expect(captureQaapExplicitUrlWorkspacePath(navigated)).to.equal(sandbox, 'a second panel of the same load agrees');
        expect(storage.getItem(QAAP_WORK_HUB_LAST_URL_WORKSPACE_KEY)).to.equal('/workspace/repos/users/me/me/qa-local-access-4',
            'not selected yet: an F5 now must still switch');

        const retried = fakeWindow(`#${sandbox}`, storage);
        expect(captureQaapExplicitUrlWorkspacePath(retried)).to.equal(sandbox, 'a load that could not select stays explicit');

        // The panel selected the project: from now on an F5 of this URL is a plain reload.
        rememberQaapUrlWorkspacePath(storage, sandbox);
        const reloaded = fakeWindow(`#${sandbox}`, storage);
        expect(captureQaapExplicitUrlWorkspacePath(reloaded)).to.equal(undefined, 'F5 keeps the restored tab strip');

        const bare = fakeWindow('', storage);
        expect(captureQaapExplicitUrlWorkspacePath(bare)).to.equal(undefined);
        expect(storage.getItem(QAAP_WORK_HUB_LAST_URL_WORKSPACE_KEY)).to.equal(sandbox, 'a bare URL does not forget the last one');
        expect(captureQaapExplicitUrlWorkspacePath(undefined)).to.equal(undefined);
    });

    it('survives a sessionStorage that throws', () => {
        const view = { location: { hash: `#${sandbox}` }, get sessionStorage(): Storage { throw new Error('denied'); } } as unknown as Window;
        expect(captureQaapExplicitUrlWorkspacePath(view)).to.equal(sandbox);
    });

    it('finds the project whose folder is exactly the URL workspace', () => {
        const projects = [
            { id: 'a', cwd: '/workspace/repos/users/me/me/qa-local-access-4' },
            { id: 'b', cwd: `${sandbox}/` },
            { id: 'c', cwd: `${sandbox}-copy` },
            { id: 'd', cwd: undefined },
        ];
        expect(findQaapProjectForUrlWorkspace(projects, sandbox, p => p.cwd)?.id).to.equal('b');
        expect(findQaapProjectForUrlWorkspace(projects, '/workspace/repos', p => p.cwd)).to.equal(undefined, 'the container is no project');
    });

    it('restores only conversations of the URL workspace when the URL named one', () => {
        expect(shouldRestoreConversationForUrlWorkspace(undefined, '/anything')).to.equal(true);
        expect(shouldRestoreConversationForUrlWorkspace(sandbox, sandbox)).to.equal(true);
        expect(shouldRestoreConversationForUrlWorkspace(sandbox, `${sandbox}/.worktrees/t1`)).to.equal(true);
        expect(shouldRestoreConversationForUrlWorkspace(sandbox, `${sandbox}-copy`)).to.equal(false);
        expect(shouldRestoreConversationForUrlWorkspace(sandbox, '/workspace/repos/users/me/me/qa-local-access-4')).to.equal(false);
        expect(shouldRestoreConversationForUrlWorkspace(sandbox, undefined)).to.equal(false);
    });

    describe('hash change in a loaded tab', () => {
        const kalea = '/workspace/repos/users/me/me/kalea';
        const base = {
            fragmentPath: kalea,
            currentWorkspacePath: '/workspace/repos/users/me/me/qa-local-access-4',
            projectFound: true,
            shownProjectId: 'qa-local-access-4',
            targetProjectId: 'kalea',
            panelShowing: true,
        };

        it('opens the new project when the header showed another one before the selection (staging regression)', () => {
            expect(resolveQaapUrlWorkspaceHashChange(base)).to.equal('open');
        });

        it('only selects when the panel is hidden or already shows the project', () => {
            expect(resolveQaapUrlWorkspaceHashChange({ ...base, panelShowing: false })).to.equal('select');
            expect(resolveQaapUrlWorkspaceHashChange({ ...base, shownProjectId: 'kalea' })).to.equal('select');
        });

        it('keeps an unknown project pending, so nothing is remembered for the next F5', () => {
            expect(resolveQaapUrlWorkspaceHashChange({ ...base, projectFound: false, targetProjectId: undefined })).to.equal('pending');
        });

        it('remembers the workspace WorkspaceService wrote for the open workspace, and ignores non-workspace fragments', () => {
            expect(resolveQaapUrlWorkspaceHashChange({ ...base, currentWorkspacePath: `${kalea}/` })).to.equal('remember');
            expect(resolveQaapUrlWorkspaceHashChange({ ...base, fragmentPath: undefined })).to.equal('ignore');
        });
    });

    it('follows a fragment change only to a workspace other than the open one', () => {
        expect(shouldFollowQaapUrlWorkspaceChange(sandbox, '/workspace/repos/users/me/me/qa-local-access-4')).to.equal(true);
        expect(shouldFollowQaapUrlWorkspaceChange(sandbox, undefined)).to.equal(true);
        expect(shouldFollowQaapUrlWorkspaceChange(sandbox, `${sandbox}/`)).to.equal(false, 'WorkspaceService writing the open workspace');
        expect(shouldFollowQaapUrlWorkspaceChange(undefined, sandbox)).to.equal(false);
    });

    describe('short project addresses (/{owner}/{repo})', () => {
        const shortSandbox = '/me/qaaq-tasks-sandbox';

        it('reads the short address like any workspace path', () => {
            expect(parseQaapUrlWorkspacePath(`#${shortSandbox}`)).to.equal(shortSandbox);
        });

        it('F5 on the short address after a long last-seen value is a plain reload', () => {
            const storage = new MemoryStorage();
            storage.setItem(QAAP_WORK_HUB_LAST_URL_WORKSPACE_KEY, sandbox);
            expect(captureQaapExplicitUrlWorkspacePath(fakeWindow(`#${shortSandbox}`, storage))).to.equal(undefined);
        });

        it('a long address after a short last-seen value is a plain reload too', () => {
            expect(resolveQaapExplicitUrlWorkspacePath(sandbox, shortSandbox)).to.equal(undefined);
        });

        it('a short address of another folder is still an explicit navigation', () => {
            expect(resolveQaapExplicitUrlWorkspacePath(shortSandbox, '/me/qa-local-access-4')).to.equal(shortSandbox);
        });

        it('hash change long to short, or short to long, of the open workspace is remembered', () => {
            expect(resolveQaapUrlWorkspaceHashChange({
                fragmentPath: shortSandbox,
                currentWorkspacePath: sandbox,
                projectFound: true,
                shownProjectId: 'a',
                targetProjectId: 'b',
                panelShowing: true,
            })).to.equal('remember');
            expect(resolveQaapUrlWorkspaceHashChange({
                fragmentPath: sandbox,
                currentWorkspacePath: shortSandbox,
                projectFound: true,
                shownProjectId: 'a',
                targetProjectId: 'b',
                panelShowing: true,
            })).to.equal('remember');
        });

        it('finds the project from a short address, long or short cwd alike', () => {
            const projects = [
                { id: 'a', cwd: '/workspace/repos/users/me/me/qa-local-access-4' },
                { id: 'b', cwd: sandbox },
            ];
            expect(findQaapProjectForUrlWorkspace(projects, shortSandbox, p => p.cwd)?.id).to.equal('b');
            expect(findQaapProjectForUrlWorkspace([{ id: 'c', cwd: shortSandbox }], sandbox, p => p.cwd)?.id).to.equal('c');
        });

        it('restores the conversations of a short address\'s folder', () => {
            expect(shouldRestoreConversationForUrlWorkspace(shortSandbox, sandbox)).to.equal(true);
            expect(shouldRestoreConversationForUrlWorkspace(shortSandbox, `${sandbox}-copy`)).to.equal(false);
            expect(shouldRestoreConversationForUrlWorkspace(shortSandbox, '/workspace/repos/users/me/me/qa-local-access-4')).to.equal(false);
        });
    });
});
