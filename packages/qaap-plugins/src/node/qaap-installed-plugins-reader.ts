// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { parseSkillFile } from '@theia/ai-core/lib/common/skill';
import { injectable, inject } from '@theia/core/shared/inversify';
import * as fs from 'fs';
import * as path from 'path';
import { QaapPluginStore } from './qaap-plugin-store';
import { isQaapPluginsEnabled } from './qaap-plugin-storage';

/** A skill of an enabled plugin: its directory is `<plugin path>/skills/<name>`, the file its `SKILL.md`. */
export interface QaapEnabledPluginSkill {
    readonly name: string;
    readonly description: string;
    readonly directory: string;
}

/** A command of an enabled plugin: a top-level Markdown file in its `commands/` directory. */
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
    /** Root of the installed copy: holds `skills/` and `commands/` only (hooks, MCP and the rest were never copied). */
    readonly path: string;
    readonly skills: QaapEnabledPluginSkill[];
    readonly commands: QaapEnabledPluginCommand[];
}

/**
 * Lists the plugins an owner has enabled, with the skills and commands that are really on disk. Plugins add no
 * MCP server, hook or agent here, so the result is all a harness turn needs. Returns nothing while `QAAP_PLUGINS`
 * is off, and skips (never fails on) a copy that is missing or whose skill has no readable `SKILL.md`.
 */
@injectable()
export class QaapInstalledPluginsReader {

    @inject(QaapPluginStore)
    protected readonly store: QaapPluginStore;

    listEnabled(owner: string): QaapEnabledPlugin[] {
        if (!isQaapPluginsEnabled()) {
            return [];
        }
        const plugins: QaapEnabledPlugin[] = [];
        for (const record of this.store.listInstalled(owner)) {
            if (!record.enabled || !fs.existsSync(record.path)) {
                continue;
            }
            const skills = record.components.skills
                .map(name => this.readSkill(record.path, name))
                .filter((skill): skill is QaapEnabledPluginSkill => skill !== undefined);
            const commands = record.components.commands
                .map(name => ({ name, file: path.join(record.path, 'commands', `${name}.md`) }))
                .filter(command => fs.existsSync(command.file));
            plugins.push({
                id: record.id,
                name: record.name,
                marketplace: record.marketplace,
                version: record.version,
                ...(record.manifest.description ? { description: record.manifest.description } : {}),
                path: record.path,
                skills,
                commands,
            });
        }
        return plugins;
    }

    protected readSkill(pluginPath: string, name: string): QaapEnabledPluginSkill | undefined {
        const directory = path.join(pluginPath, 'skills', name);
        try {
            const parsed = parseSkillFile(fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8'));
            const description = parsed.metadata?.description?.trim();
            if (!description) {
                return undefined;
            }
            return { name, description, directory };
        } catch {
            return undefined;
        }
    }
}
