// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable, inject, optional, postConstruct } from '@theia/core/shared/inversify';
import * as path from 'path';
import URI from '@theia/core/lib/common/uri';
import { DefaultSkillService } from '@theia/ai-core/lib/browser/skill-service';
import { PreferenceService } from '@theia/core/lib/common';
import { Skill, SKILL_FILE_NAME } from '@theia/ai-core/lib/common/skill';
import { PREFERENCE_NAME_SKILL_DIRECTORIES } from '@theia/ai-core/lib/common/ai-core-preferences';
import { FileChangesEvent, FileChangeType } from '@theia/filesystem/lib/common/files';
import { readQaapAuthUser } from '@theia/qaap-adapters/lib/browser/qaap-auth-session';
import { safeUserIdSegment } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import {
    QaapProjectSkillRoots,
    qaapProjectSkillDirectoryPaths,
} from '@theia/qaap-adapters/lib/common/qaap-project-skill-roots';
import {
    QAAP_SYSTEM_SKILLS_DIR_ENV,
    qaapPerUserSkillsDirectory,
} from '../common/qaap-system-skills';
import {
    QAAP_DISABLED_SKILLS_PREF,
    isQaapSkillEnabled,
    readDisabledSkillNames,
    withQaapSkillEnabled,
} from './qaap-skills-preferences';

@injectable()
export class QaapSkillService extends DefaultSkillService {

    @inject(QaapProjectSkillRoots) @optional()
    protected readonly projectSkillRoots?: QaapProjectSkillRoots;

    @inject(PreferenceService)
    protected readonly preferenceService: PreferenceService;

    protected qaapServiceDisposed = false;

    /**
     * Do not block {@link SkillService.ready} on the first full directory scan — hosted scans can
     * take 20–30s while SkillPromptCoordinator (and the whole onStart chain) waits on `ready`.
     * Override upstream {@link DefaultSkillService.init} so this class keeps a single
     * {@link postConstruct} hook (Inversify rejects a second decorator on subclasses).
     */
    @postConstruct()
    protected override init(): void {
        this.toDisposeOnServiceDispose.push(this.fileService.onDidFilesChange((event: FileChangesEvent) => {
            const isRelevantChange = event.changes.some(change => {
                const isAddedOrDeleted = change.type === FileChangeType.ADDED || change.type === FileChangeType.DELETED;
                if (!isAddedOrDeleted && change.resource.path.base !== SKILL_FILE_NAME) {
                    return false;
                }
                // Workspace watches can report a whole tree at an added or deleted ancestor.
                return Array.from(this.watchedDirectories).some(dir => dir.isEqualOrParent(change.resource)
                    || (isAddedOrDeleted && change.resource.isEqualOrParent(dir)));
            });
            if (isRelevantChange) {
                this.scheduleUpdate();
            }
        }));

        void this.workspaceService.ready.then(() => {
            if (this.qaapServiceDisposed) {
                return;
            }
            this._ready.resolve();
            this.lastSkillDirectoriesValue = JSON.stringify(this.preferences[PREFERENCE_NAME_SKILL_DIRECTORIES]);

            this.toDisposeOnServiceDispose.push(this.preferences.onPreferenceChanged(event => {
                if (event.preferenceName === PREFERENCE_NAME_SKILL_DIRECTORIES) {
                    const currentValue = JSON.stringify(this.preferences[PREFERENCE_NAME_SKILL_DIRECTORIES]);
                    if (currentValue === this.lastSkillDirectoriesValue) {
                        return;
                    }
                    this.lastSkillDirectoriesValue = currentValue;
                    this.scheduleUpdate();
                }
            }));

            this.toDisposeOnServiceDispose.push(this.preferenceService.onPreferenceChanged(event => {
                if (event.preferenceName === QAAP_DISABLED_SKILLS_PREF) {
                    this.onSkillsChangedEmitter.fire();
                }
            }));

            this.toDisposeOnServiceDispose.push(this.workspaceService.onWorkspaceChanged(() => {
                this.scheduleUpdate();
            }));

            void this.update();
        });
        const projectRootsSubscription = this.projectSkillRoots?.onDidChange(() => this.scheduleUpdate());
        if (projectRootsSubscription) {
            this.toDisposeOnServiceDispose.push(projectRootsSubscription);
        }
    }

    override dispose(): void {
        this.qaapServiceDisposed = true;
        super.dispose();
    }

    /** All discovered skills, including ones disabled in the composer. */
    getDiscoveredSkills(): Skill[] {
        return Array.from(this.skills.values());
    }

    override getSkills(): Skill[] {
        return this.getDiscoveredSkills().filter(skill => this.isSkillEnabled(skill.name));
    }

    override getSkill(name: string): Skill | undefined {
        const skill = super.getSkill(name);
        if (!skill || !this.isSkillEnabled(skill.name)) {
            return undefined;
        }
        return skill;
    }

    isSkillEnabled(skillName: string): boolean {
        return isQaapSkillEnabled(skillName, this.getDisabledSkillNames());
    }

    async setSkillEnabled(skillName: string, enabled: boolean): Promise<void> {
        const next = withQaapSkillEnabled(this.getDisabledSkillNames(), skillName, enabled);
        await this.preferenceService.updateValue(QAAP_DISABLED_SKILLS_PREF, next);
    }

    protected getDisabledSkillNames(): string[] {
        return readDisabledSkillNames(this.preferenceService.get(QAAP_DISABLED_SKILLS_PREF, []));
    }

    protected override getWorkspaceSkillsDirectoryPaths(): string[] {
        const paths = super.getWorkspaceSkillsDirectoryPaths();
        if (!this.projectSkillRoots) {
            return paths;
        }
        const supplemental = this.projectSkillRoots.getProjectRootPaths().flatMap(root => qaapProjectSkillDirectoryPaths(root));
        return [...new Set([...supplemental, ...paths])];
    }

    /**
     * Qaap replaces upstream home-wide defaults (`~/.theia/skills`, `~/.agents/skills`) with:
     * - bundled system skills (same for every user), and
     * - per-user custom skills under `~/.qaap/users/{login}/skills`.
     */
    protected override async getDefaultSkillsDirectoryPaths(): Promise<string[]> {
        const envVar = await this.envVariablesServer.getValue(QAAP_SYSTEM_SKILLS_DIR_ENV);
        const systemDir = envVar?.value?.trim();
        return systemDir ? [systemDir] : [];
    }

    protected async getQaapUserSkillDirectories(homePath: string): Promise<string[]> {
        const user = readQaapAuthUser();
        if (!user?.login?.trim()) {
            return [];
        }
        const tenantConfigRoot = await this.envVariablesServer.getValue('QAAP_TENANT_CONFIG_ROOT');
        if (tenantConfigRoot?.value?.trim()) {
            // The backend advertises the effective root rather than making the browser
            // guess the host HOME. This remains correct when the root is overridden by
            // deployment configuration or when the browser and backend run on different OSes.
            return [path.join(tenantConfigRoot.value, safeUserIdSegment(user.login), 'skills')];
        }
        return [qaapPerUserSkillsDirectory(homePath, user.login)];
    }

    protected override async update(): Promise<void> {
        await super.update();
        // Per-user skill roots run after bundled system skills. Do not await them here:
        // SkillPromptCoordinator blocks startup on skillService.ready, which resolves only
        // when this update() promise settles — hanging on env/home RPC or file watchers
        // leaves the UI on the splash/logo indefinitely.
        void this.refreshQaapUserSkillDirectories();
    }

    protected async refreshQaapUserSkillDirectories(): Promise<void> {
        if (this.qaapServiceDisposed) {
            return;
        }
        const homeDirUri = await this.envVariablesServer.getHomeDirUri();
        if (this.qaapServiceDisposed) {
            return;
        }
        const homePath = new URI(homeDirUri).path.fsPath();
        let changed = false;

        for (const directoryPath of await this.getQaapUserSkillDirectories(homePath)) {
            if (this.qaapServiceDisposed) {
                return;
            }
            const directoryUri = URI.fromFilePath(directoryPath);
            if (Array.from(this.watchedDirectories).some(watched => watched.toString() === directoryUri.toString())) {
                continue;
            }
            try {
                const before = this.skills.size;
                this.watchedDirectories.add(directoryUri);
                await this.processSkillDirectory(directoryUri, false, this.skills);
                if (this.skills.size > before) {
                    changed = true;
                }
            } catch (error) {
                this.logger.error(`Error processing directory '${directoryPath}': ${error}`);
            }
        }

        if (changed) {
            this.onSkillsChangedEmitter.fire();
        }
    }

}
