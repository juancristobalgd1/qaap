// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as fs from 'fs';
import * as path from 'path';

/** Command names the installer validates and the reader lists. */
export const QAAP_PLUGIN_COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9-_.]{0,63}$/;

/** A command file of a plugin: `name` is its file name without `.md`. */
export interface QaapPluginCommandFile {
    readonly name: string;
    readonly file: string;
}

/**
 * Where a plugin keeps its skills and commands. The installer (which validates them) and the reader (which lists them
 * for a turn) both use these functions, so they always agree on what a plugin contains.
 */
export namespace QaapPluginComponents {

    /** A skill is the directory itself when it holds SKILL.md, otherwise each immediate subdirectory that does. */
    export function skillDirectories(root: string, skillPath: string): string[] {
        const directory = path.join(root, skillPath);
        if (!isDirectory(directory)) {
            return [];
        }
        if (fs.existsSync(path.join(directory, 'SKILL.md'))) {
            return [directory];
        }
        return fs.readdirSync(directory)
            .map(entry => path.join(directory, entry))
            .filter(entry => isDirectory(entry) && fs.existsSync(path.join(entry, 'SKILL.md')));
    }

    /** The top-level Markdown files of a command directory whose names are valid command names. */
    export function commandFiles(root: string, commandPath: string): QaapPluginCommandFile[] {
        const directory = path.join(root, commandPath);
        if (!isDirectory(directory)) {
            return [];
        }
        const commands: QaapPluginCommandFile[] = [];
        for (const entry of fs.readdirSync(directory)) {
            const name = entry.endsWith('.md') ? entry.slice(0, -3) : undefined;
            const file = path.join(directory, entry);
            if (name !== undefined && QAAP_PLUGIN_COMMAND_NAME_PATTERN.test(name) && isFile(file)) {
                commands.push({ name, file });
            }
        }
        return commands;
    }

    export function isDirectory(target: string): boolean {
        try {
            return fs.statSync(target).isDirectory();
        } catch {
            return false;
        }
    }

    function isFile(target: string): boolean {
        try {
            return fs.statSync(target).isFile();
        } catch {
            return false;
        }
    }
}
