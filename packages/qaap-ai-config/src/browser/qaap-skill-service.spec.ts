// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableImportJSDOM = enableJSDOM();
import URI from '@theia/core/lib/common/uri';
import { FileChangeType, FileChangesEvent } from '@theia/filesystem/lib/common/files';
import { PREFERENCE_NAME_SKILL_DIRECTORIES } from '@theia/ai-core/lib/common/ai-core-preferences';
import { QaapSkillService } from './qaap-skill-service';
import { QAAP_DISABLED_SKILLS_PREF } from './qaap-skills-preferences';
disableImportJSDOM();

describe('QaapSkillService', () => {

    it('keeps subscriptions across scans, watches absent user roots, and disposes subscriptions', async () => {
        const listeners = new Map<string, Set<(event: never) => void>>();
        const disposedSubscriptions: string[] = [];
        const subscribe = <T>(name: string, listener: (event: T) => void): { dispose(): void } => {
            const group = listeners.get(name) ?? new Set<(event: never) => void>();
            group.add(listener as (event: never) => void);
            listeners.set(name, group);
            return { dispose: () => { group.delete(listener as (event: never) => void); disposedSubscriptions.push(name); } };
        };
        const fire = <T>(name: string, event: T): void => {
            for (const listener of listeners.get(name) ?? []) {
                listener(event as never);
            }
        };

        const watchedPaths: string[] = [];
        let disposedWatchers = 0;
        const watchWaiters: Array<() => void> = [];
        const userSkillsUri = URI.fromFilePath('/home/alice/.qaap/users/alice/skills');
        const service = new class extends QaapSkillService {
            private scanWaiters: Array<() => void> = [];

            start(): void {
                this.init();
            }

            nextScan(): Promise<void> {
                return new Promise(resolve => this.scanWaiters.push(resolve));
            }

            protected override scheduleUpdate(): void {
                void this.update();
            }

            protected override async update(): Promise<void> {
                await super.update();
                this.scanWaiters.shift()?.();
            }

            protected override async getQaapUserSkillDirectories(): Promise<string[]> {
                return [userSkillsUri.path.fsPath()];
            }
        }();

        Object.assign(service, {
            fileService: {
                onDidFilesChange: (listener: (event: FileChangesEvent) => void) => subscribe('files', listener),
                exists: async () => false,
                watch: (uri: URI) => {
                    watchedPaths.push(uri.toString());
                    watchWaiters.shift()?.();
                    return { dispose: () => disposedWatchers++ };
                },
            },
            preferences: Object.assign({
                onDidPreferenceChanged: undefined,
                onPreferenceChanged: (listener: (event: { preferenceName: string }) => void) => subscribe('preferences', listener),
            }, { [PREFERENCE_NAME_SKILL_DIRECTORIES]: [] }),
            preferenceService: {
                onPreferenceChanged: (listener: (event: { preferenceName: string }) => void) => subscribe('disabled-skills', listener),
            },
            workspaceService: {
                ready: Promise.resolve(),
                onWorkspaceChanged: (listener: () => void) => subscribe('workspace', listener),
                tryGetRoots: () => [],
            },
            envVariablesServer: {
                getHomeDirUri: async () => URI.fromFilePath('/home/alice').toString(),
                getValue: async () => undefined,
            },
            skillDirectoryContributions: { getContributions: () => [] },
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
            projectSkillRoots: { onDidChange: (listener: () => void) => subscribe('project-roots', listener), getProjectRootPaths: () => [] },
        });

        const initialScan = service.nextScan();
        const initialWatch = new Promise<void>(resolve => watchWaiters.push(resolve));
        service.start();
        await Promise.all([initialScan, initialWatch]);
        expect(watchedPaths).to.deep.equal([userSkillsUri.toString()]);
        expect(listeners.get('files')?.size).to.equal(1);

        let skillChanges = 0;
        service.onSkillsChanged(() => skillChanges++);
        fire('disabled-skills', { preferenceName: QAAP_DISABLED_SKILLS_PREF });
        expect(skillChanges).to.equal(1);

        const rescan = service.nextScan();
        const rescanWatch = new Promise<void>(resolve => watchWaiters.push(resolve));
        fire('files', { changes: [{ resource: userSkillsUri.parent, type: FileChangeType.ADDED }] });
        await Promise.all([rescan, rescanWatch]);
        expect(watchedPaths).to.deep.equal([userSkillsUri.toString(), userSkillsUri.toString()]);
        expect(disposedWatchers).to.equal(1);
        expect(listeners.get('files')?.size).to.equal(1);

        const scanFor = async (event: { changes: Array<{ resource: URI; type: FileChangeType }> }): Promise<void> => {
            const scan = service.nextScan();
            const watch = new Promise<void>(resolve => watchWaiters.push(resolve));
            fire('files', event);
            await Promise.all([scan, watch]);
        };
        await scanFor({ changes: [{ resource: userSkillsUri.resolve('demo/SKILL.md'), type: FileChangeType.UPDATED }] });
        await scanFor({ changes: [{ resource: userSkillsUri.parent, type: FileChangeType.DELETED }] });
        expect(watchedPaths).to.have.length(4);
        expect(disposedWatchers).to.equal(3);
        expect(listeners.get('files')?.size).to.equal(1);

        const skillChangesBeforeDispose = skillChanges;
        service.dispose();
        expect(disposedWatchers).to.equal(4);
        expect(disposedSubscriptions).to.include.members(['files', 'preferences', 'disabled-skills', 'workspace', 'project-roots']);
        fire('disabled-skills', { preferenceName: QAAP_DISABLED_SKILLS_PREF });
        fire('files', { changes: [{ resource: userSkillsUri, type: FileChangeType.ADDED }] });
        fire('workspace', undefined);
        expect(skillChanges).to.equal(skillChangesBeforeDispose);
        expect(listeners.get('files')?.size).to.equal(0);
    });

    it('does not register listeners after disposal while workspace readiness is pending', async () => {
        let resolveWorkspaceReady: (() => void) | undefined;
        const workspaceReady = new Promise<void>(resolve => { resolveWorkspaceReady = resolve; });
        const service = new class extends QaapSkillService {
            start(): void {
                this.init();
            }
        }();
        const registrations: string[] = [];
        const subscribe = (name: string): { dispose(): void } => {
            registrations.push(name);
            return { dispose: () => undefined };
        };
        Object.assign(service, {
            fileService: { onDidFilesChange: () => subscribe('files') },
            preferences: { onPreferenceChanged: () => subscribe('preferences') },
            preferenceService: { onPreferenceChanged: () => subscribe('disabled-skills') },
            workspaceService: { ready: workspaceReady, onWorkspaceChanged: () => subscribe('workspace') },
            projectSkillRoots: { onDidChange: () => subscribe('project-roots') },
        });

        service.start();
        service.dispose();
        resolveWorkspaceReady?.();
        await workspaceReady;
        await Promise.resolve();
        expect(registrations).to.deep.equal(['files', 'project-roots']);
    });
});
