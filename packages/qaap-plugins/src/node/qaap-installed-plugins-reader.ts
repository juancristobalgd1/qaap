// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { parseSkillFile } from '@theia/ai-core/lib/common/skill';
import { injectable, inject } from '@theia/core/shared/inversify';
import * as fs from 'fs';
import * as path from 'path';
import { isValidQaapPluginName, normalizeQaapPluginRelativePath } from '../common/qaap-plugin-manifest';
import { normalizeQaapPluginOwner } from '../common/qaap-plugin-owner';
import { QAAP_BROWSER_PLUGIN_ID, QAAP_BUILTIN_MARKETPLACE, QAAP_DIVE_PLUGIN_ID } from '../common/qaap-browser-plugin';
import { QAAP_OFFICE_MARKETPLACE } from '../common/qaap-office-apps';
import { QaapPluginComponents } from './qaap-plugin-components';
import { QaapPluginStore } from './qaap-plugin-store';
import { isQaapPluginsEnabled } from './qaap-plugin-storage';

/** A skill of an enabled plugin: `directory` is the skill's own directory (holding its SKILL.md), wherever the manifest put it. */
export interface QaapEnabledPluginSkill {
    readonly name: string;
    readonly description: string;
    readonly directory: string;
}

/** A command of an enabled plugin: a Markdown file in one of the command directories its manifest declares. */
export interface QaapEnabledPluginCommand {
    readonly name: string;
    readonly file: string;
}

/** An enabled, installed plugin as an agent turn sees it (read-only paths in the plugin cache). */
export interface QaapEnabledPlugin {
    readonly id: string;
    readonly name: string;
    readonly marketplace: string;
    readonly version: string;
    readonly description?: string;
    /** Root of the installed copy: holds the declared skill and command directories only (hooks, MCP and the rest were never copied). */
    readonly path: string;
    readonly skills: QaapEnabledPluginSkill[];
    readonly commands: QaapEnabledPluginCommand[];
}

/**
 * Lists the plugins an owner has enabled, with the skills and commands that are really on disk, found where the
 * manifest declares them. Plugins add no MCP server, hook or agent here, so the result is all a harness turn needs.
 * Returns nothing while `QAAP_PLUGINS` is off, and skips (never fails on) a copy that is missing or whose skill has
 * no readable `SKILL.md`.
 */
@injectable()
export class QaapInstalledPluginsReader {

    @inject(QaapPluginStore)
    protected readonly store: QaapPluginStore;

    /** `owner` is the login as the agent turn holds it; it is normalized the way the API stores owners. */
    listEnabled(owner: string): QaapEnabledPlugin[] {
        if (!isQaapPluginsEnabled()) {
            return [];
        }
        const plugins: QaapEnabledPlugin[] = [];
        for (const record of this.store.listInstalled(normalizeQaapPluginOwner(owner))) {
            if (!record.enabled || record.marketplace === QAAP_OFFICE_MARKETPLACE || record.marketplace === QAAP_BUILTIN_MARKETPLACE || !fs.existsSync(record.path)) {
                continue;
            }
            plugins.push({
                id: record.id,
                name: record.name,
                marketplace: record.marketplace,
                version: record.version,
                ...(record.manifest.description ? { description: record.manifest.description } : {}),
                path: record.path,
                skills: this.collectSkills(record.path, this.declaredPaths(record.manifest.skillPaths, 'skills')),
                commands: this.collectCommands(record.path, this.declaredPaths(record.manifest.commandPaths, 'commands')),
            });
        }
        return plugins;
    }

    /**
     * Whether a specific plugin id is enabled for `owner`. Built-in runtime drivers (such as `qaaq-browser@qaaq-builtin`)
     * pass `defaultWhenUninstalled = true` so they stay active until explicitly toggled off; third-party drivers pass
     * `false` so they activate only when installed and enabled. When `QAAP_PLUGINS` is off, returns
     * `defaultWhenUninstalled` without touching the plugin SQLite database.
     */
    isPluginEnabled(owner: string | undefined, pluginId: string, defaultWhenUninstalled = false): boolean {
        if (!isQaapPluginsEnabled()) {
            return defaultWhenUninstalled;
        }
        const trimmedOwner = owner?.trim();
        if (!trimmedOwner) {
            return defaultWhenUninstalled;
        }
        const normalizedOwner = normalizeQaapPluginOwner(trimmedOwner);
        if (pluginId === QAAP_BROWSER_PLUGIN_ID && this.store.getInstalled(normalizedOwner, QAAP_DIVE_PLUGIN_ID)?.enabled === true) {
            return true;
        }
        const record = this.store.getInstalled(normalizedOwner, pluginId);
        return record ? record.enabled : defaultWhenUninstalled;
    }

    /** The directories the installer validated; a row stored before they were kept falls back to the default folder. */
    protected declaredPaths(stored: string[] | undefined, fallback: string): string[] {
        const paths = stored ?? [fallback];
        return paths
            .map(value => normalizeQaapPluginRelativePath(value))
            .filter((value): value is string => value !== undefined);
    }

    protected collectSkills(root: string, skillPaths: readonly string[]): QaapEnabledPluginSkill[] {
        const skills: QaapEnabledPluginSkill[] = [];
        for (const skillPath of skillPaths) {
            for (const directory of QaapPluginComponents.skillDirectories(root, skillPath)) {
                const skill = this.readSkill(directory);
                if (skill && !skills.some(existing => existing.name === skill.name)) {
                    skills.push(skill);
                }
            }
        }
        return skills;
    }

    protected collectCommands(root: string, commandPaths: readonly string[]): QaapEnabledPluginCommand[] {
        const commands: QaapEnabledPluginCommand[] = [];
        for (const commandPath of commandPaths) {
            for (const command of QaapPluginComponents.commandFiles(root, commandPath)) {
                if (!commands.some(existing => existing.name === command.name)) {
                    commands.push(command);
                }
            }
        }
        return commands;
    }

    protected readSkill(directory: string): QaapEnabledPluginSkill | undefined {
        try {
            const parsed = parseSkillFile(fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8'));
            const name = parsed.metadata?.name;
            const description = parsed.metadata?.description?.trim();
            if (!name || !description || !isValidQaapPluginName(name)) {
                return undefined;
            }
            return { name, description, directory };
        } catch {
            return undefined;
        }
    }
}
