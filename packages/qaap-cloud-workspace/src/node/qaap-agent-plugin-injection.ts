// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable, inject, optional } from '@theia/core/shared/inversify';
import { resolveQaapHarnessBaseId } from '@theia/qaap-shared-core/lib/common/qaap-harness-launch-settings';
import {
    QaapEnabledPlugin,
    QaapEnabledPluginCommand,
    QaapEnabledPluginSkill,
    QaapInstalledPluginsReader,
} from '@theia/qaap-plugins/lib/node/qaap-installed-plugins-reader';
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { QAAP_AGENT_PLUGIN_STAGE_PREFIX, registerQaapAgentPluginStage, releaseQaapAgentPluginStages } from './qaap-agent-delegation-launch';
import type { AgentPromptOwner } from './qaap-agent-task-runner-utils';

/** Largest preamble block the plugins add to a turn's prompt. */
export const QAAP_AGENT_PLUGIN_PREAMBLE_MAX_BYTES = 2048;

/** A skill of a staged plugin: `file` is its SKILL.md inside the staged copy (the same absolute path in a sandbox). */
export interface QaapStagedPluginSkill {
    readonly name: string;
    readonly description: string;
    readonly file: string;
}

/** A command of a staged plugin: `file` is its Markdown file inside the staged copy. */
export interface QaapStagedPluginCommand {
    readonly name: string;
    readonly file: string;
}

/** One enabled plugin, staged read-only for one turn: `dir` holds `.claude-plugin/plugin.json`, `skills/`, `commands/` only. */
export interface QaapStagedPlugin {
    readonly id: string;
    readonly name: string;
    readonly dir: string;
    readonly skillsDir?: string;
    readonly commandsDir?: string;
    readonly skills: readonly QaapStagedPluginSkill[];
    readonly commands: readonly QaapStagedPluginCommand[];
}

/** What a turn gets from the plugins: flags for the harness command, and a prompt block for what the flags cannot carry. */
export interface QaapAgentPluginTurn {
    readonly plugins: readonly QaapStagedPlugin[];
    /** Already quoted, leading space included; empty when no native flag applies. */
    readonly argv: string;
    /** The preamble block for skills and commands the harness does not load natively. */
    readonly preamble?: string;
}

export interface QaapAgentPluginTurnInput {
    readonly taskId: string;
    readonly ownerLogin: string;
    readonly pluginIds?: readonly string[];
    /** The harness the turn runs (its agent id, or a harness key that resolves to one); native flags need a detected binary. */
    readonly harnessId?: string;
    /** The detected binary of the harness. Undefined for a custom command: those always get the preamble. */
    readonly bin?: string;
    /** Directory the staged copies go below: the sandbox's shared root's delegation directory, or undefined (OS temp dir). */
    readonly baseDir?: string;
    readonly owner?: AgentPromptOwner;
    readonly quote: (value: string) => string;
}

/** Native flags per harness: the flag the harness's `--help` must mention before Qaap relies on it. */
export namespace QaapAgentPluginFlags {
    export const CLAUDE_PLUGIN_DIR = '--plugin-dir';
    export const COPILOT_PLUGIN_DIR = '--plugin-dir';
    export const PI_SKILL = '--skill';
    export const PI_PROMPT_TEMPLATE = '--prompt-template';
}

/** The prompt block that lists plugin skills (with the file to read first) and commands, capped by bytes. */
export namespace QaapAgentPluginPreamble {
    const HEADER = '# Installed plugins\nThese plugins are installed for this workspace. Before you use one of their skills or commands, read its file in full.';
    const DESCRIPTION_MAX_CHARS = 200;
    /** Room kept for the "+N more" line. */
    const MORE_RESERVE_BYTES = 48;

    export function build(
        skills: readonly { readonly plugin: string; readonly skill: QaapStagedPluginSkill }[],
        commands: readonly { readonly plugin: string; readonly command: QaapStagedPluginCommand }[],
        maxBytes: number = QAAP_AGENT_PLUGIN_PREAMBLE_MAX_BYTES,
    ): string | undefined {
        const items = [
            ...skills.map(({ plugin, skill }) => `- Skill ${skill.name} (${plugin}): ${truncate(skill.description, DESCRIPTION_MAX_CHARS)} Read ${skill.file} before using it.`),
            ...commands.map(({ plugin, command }) => `- Command /${plugin}:${command.name}: read ${command.file} and follow it.`),
        ];
        if (items.length === 0) {
            return undefined;
        }
        const kept: string[] = [];
        let size = Buffer.byteLength(HEADER, 'utf8');
        for (const item of items) {
            const next = size + 1 + Buffer.byteLength(item, 'utf8');
            if (next > maxBytes - MORE_RESERVE_BYTES) {
                break;
            }
            kept.push(item);
            size = next;
        }
        const more = items.length - kept.length;
        return [HEADER, ...kept, ...(more > 0 ? [`+${more} more`] : [])].join('\n');
    }

    function truncate(text: string, max: number): string {
        const flat = text.replace(/\s+/g, ' ').trim();
        return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
    }
}

/** Where a harness binary is, from a bare name on PATH or an absolute path. Undefined when it cannot be found. */
export namespace QaapHarnessBinary {
    export function resolve(bin: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
        if (path.isAbsolute(bin)) {
            return fs.existsSync(bin) ? bin : undefined;
        }
        for (const dir of (env.PATH ?? '').split(path.delimiter)) {
            if (!dir) {
                continue;
            }
            const candidate = path.join(dir, bin);
            try {
                if (fs.statSync(candidate).isFile()) {
                    fs.accessSync(candidate, fs.constants.X_OK);
                    return candidate;
                }
            } catch {
                // Not here: keep looking on PATH.
            }
        }
        return undefined;
    }
}

/**
 * Whether a harness CLI advertises a flag, read from `<cli> --help`. The help text is cached per resolved binary
 * path and mtime, so an upgrade re-probes; a timeout, a failed run or a missing binary means "unsupported".
 */
@injectable()
export class QaapHarnessFlagProbe {

    /** Budget of one `--help` run. */
    static readonly TIMEOUT_MS = 5000;

    protected readonly helpByBinary = new Map<string, Promise<string>>();

    /** Runs `<file> --help`; a seam for tests. Resolves to the output, or to '' on any failure. */
    protected runHelp: (file: string) => Promise<string> = (file: string) => new Promise<string>(resolve => {
        execFile(file, ['--help'], { timeout: QaapHarnessFlagProbe.TIMEOUT_MS, maxBuffer: 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
            resolve(error ? '' : `${stdout}${stderr}`);
        });
    });

    async supports(bin: string, flag: string): Promise<boolean> {
        const resolved = QaapHarnessBinary.resolve(bin);
        if (!resolved) {
            return false;
        }
        let mtime: number;
        try {
            mtime = fs.statSync(resolved).mtimeMs;
        } catch {
            return false;
        }
        const key = `${resolved}\0${mtime}`;
        let help = this.helpByBinary.get(key);
        if (!help) {
            for (const stale of [...this.helpByBinary.keys()].filter(existing => existing.startsWith(`${resolved}\0`))) {
                this.helpByBinary.delete(stale);
            }
            help = this.runHelp(resolved);
            this.helpByBinary.set(key, help);
        }
        return (await help).includes(flag);
    }
}

/**
 * Stages the enabled plugins of a turn as read-only copies and decides how each harness gets them: native flags
 * (Claude and Copilot `--plugin-dir`; Pi `--skill` and `--prompt-template`) when its probe passes, otherwise the
 * preamble. Returns nothing when there is nothing to inject, so a turn without plugins is unchanged.
 */
@injectable()
export class QaapAgentPluginInjection {

    @inject(QaapInstalledPluginsReader) @optional()
    protected readonly reader?: QaapInstalledPluginsReader;

    @inject(QaapHarnessFlagProbe)
    protected readonly probe: QaapHarnessFlagProbe;

    async prepareTurn(input: QaapAgentPluginTurnInput): Promise<QaapAgentPluginTurn | undefined> {
        releaseQaapAgentPluginStages(input.taskId);
        const enabled = this.reader?.listEnabled(input.ownerLogin) ?? [];
        const selected = new Set(input.pluginIds);
        const plugins = selected.size ? [...enabled.filter(plugin => selected.has(plugin.id)), ...enabled.filter(plugin => !selected.has(plugin.id))] : enabled;
        if (plugins.length === 0) {
            return undefined;
        }
        let staged: QaapStagedPlugin[];
        try {
            staged = this.stage(input.taskId, plugins, input.baseDir);
        } catch (error) {
            releaseQaapAgentPluginStages(input.taskId);
            console.warn(`[qaap-plugins] the turn runs without plugins: ${(error as NodeJS.ErrnoException)?.code ?? 'error'}`);
            return undefined;
        }
        const native = await this.nativeFlags(input, staged);
        const skills = native.skills ? [] : staged.flatMap(plugin => plugin.skills.map(skill => ({ plugin: plugin.name, skill })));
        const commands = native.commands ? [] : staged.flatMap(plugin => plugin.commands.map(command => ({ plugin: plugin.name, command })));
        const selection = staged.filter(plugin => selected.has(plugin.id)).map(plugin => {
            const names = plugin.skills.slice(0, 20).map(skill => skill.name).join(', ');
            return names
                ? `The user selected the plugin ${plugin.name}. Prefer its skills: ${names}. Read each SKILL.md before using it.`
                : `The user selected the plugin ${plugin.name}. Prefer its commands when relevant.`;
        });
        const preamble = [...selection, QaapAgentPluginPreamble.build(skills, commands)].filter(Boolean).join('\n') || undefined;
        if (!native.argv && !preamble) {
            return undefined;
        }
        return { plugins: staged, argv: native.argv, preamble };
    }

    /** Copies each enabled skill directory and command file (read-only, under the names they are staged by) below a fresh directory of the turn, and tracks it for release. */
    protected stage(taskId: string, plugins: readonly QaapEnabledPlugin[], baseDir: string | undefined): QaapStagedPlugin[] {
        const root = path.join(baseDir ?? os.tmpdir(), `${QAAP_AGENT_PLUGIN_STAGE_PREFIX}${randomBytes(16).toString('hex')}`);
        fs.mkdirSync(root, { mode: 0o700 });
        registerQaapAgentPluginStage(taskId, root);
        const staged: QaapStagedPlugin[] = [];
        for (const plugin of plugins) {
            const dir = path.join(root, plugin.name);
            if (fs.existsSync(dir)) {
                // Two marketplaces with one plugin name: the first one wins for this turn.
                continue;
            }
            fs.mkdirSync(dir, { mode: 0o755 });
            const manifestDir = path.join(dir, '.claude-plugin');
            fs.mkdirSync(manifestDir, { mode: 0o755 });
            const manifestFile = path.join(manifestDir, 'plugin.json');
            fs.writeFileSync(manifestFile, JSON.stringify({ name: plugin.name, version: plugin.version, description: plugin.description ?? '' }), 'utf8');
            fs.chmodSync(manifestFile, 0o444);
            fs.chmodSync(manifestDir, 0o555);
            const skills = stageSkills(plugin.skills, path.join(dir, 'skills'));
            const commands = stageCommands(plugin.commands, path.join(dir, 'commands'));
            fs.chmodSync(dir, 0o555);
            staged.push({
                id: plugin.id,
                name: plugin.name,
                dir,
                ...(skills.skillsDir ? { skillsDir: skills.skillsDir } : {}),
                ...(commands.commandsDir ? { commandsDir: commands.commandsDir } : {}),
                skills: skills.skills,
                commands: commands.commands,
            });
        }
        fs.chmodSync(root, 0o555);
        return staged;
    }

    protected async nativeFlags(input: QaapAgentPluginTurnInput, staged: readonly QaapStagedPlugin[]): Promise<{ argv: string; skills: boolean; commands: boolean }> {
        const none = { argv: '', skills: false, commands: false };
        if (!input.bin || !input.harnessId) {
            return none;
        }
        const { quote } = input;
        const harness = resolveQaapHarnessBaseId(input.harnessId);
        if (harness === 'claude' || harness === 'copilot') {
            const flag = harness === 'claude' ? QaapAgentPluginFlags.CLAUDE_PLUGIN_DIR : QaapAgentPluginFlags.COPILOT_PLUGIN_DIR;
            if (!await this.probe.supports(input.bin, flag)) {
                return none;
            }
            return { argv: staged.map(plugin => ` ${flag} ${quote(plugin.dir)}`).join(''), skills: true, commands: true };
        }
        if (harness === 'pi') {
            const skills = await this.probe.supports(input.bin, QaapAgentPluginFlags.PI_SKILL);
            const commands = await this.probe.supports(input.bin, QaapAgentPluginFlags.PI_PROMPT_TEMPLATE);
            const argv = [
                ...(skills ? staged.filter(plugin => plugin.skillsDir).map(plugin => ` ${QaapAgentPluginFlags.PI_SKILL} ${quote(plugin.skillsDir!)}`) : []),
                ...(commands ? staged.filter(plugin => plugin.commandsDir).map(plugin => ` ${QaapAgentPluginFlags.PI_PROMPT_TEMPLATE} ${quote(plugin.commandsDir!)}`) : []),
            ].join('');
            return { argv, skills, commands };
        }
        return none;
    }
}

/** Copies a directory tree read-only (files 0444, directories 0555); symlinks and other entries are skipped. Undefined when the source is absent. */
function copyReadOnlyDirectory(source: string, target: string): string | undefined {
    if (!fs.existsSync(source) || !fs.lstatSync(source).isDirectory()) {
        return undefined;
    }
    copyTree(source, target);
    return target;
}

function copyTree(source: string, target: string): void {
    fs.mkdirSync(target, { mode: 0o755 });
    for (const entry of fs.readdirSync(source)) {
        const from = path.join(source, entry);
        const to = path.join(target, entry);
        const stat = fs.lstatSync(from);
        if (stat.isDirectory()) {
            copyTree(from, to);
        } else if (stat.isFile()) {
            fs.copyFileSync(from, to);
            fs.chmodSync(to, 0o444);
        }
    }
    fs.chmodSync(target, 0o555);
}

/**
 * Copies each skill directory read-only as `skills/<name>/`. A name already staged, or a directory that cannot be
 * copied (absent, or a link), is left out, so the staged list is exactly what is on disk.
 */
function stageSkills(skills: readonly QaapEnabledPluginSkill[], skillsDir: string): { skillsDir?: string; skills: QaapStagedPluginSkill[] } {
    const staged: QaapStagedPluginSkill[] = [];
    for (const skill of skills) {
        if (staged.some(existing => existing.name === skill.name)) {
            continue;
        }
        fs.mkdirSync(skillsDir, { recursive: true, mode: 0o755 });
        const target = path.join(skillsDir, skill.name);
        if (copyReadOnlyDirectory(skill.directory, target) === undefined) {
            continue;
        }
        staged.push({ name: skill.name, description: skill.description, file: path.join(target, 'SKILL.md') });
    }
    if (staged.length === 0) {
        return { skills: staged };
    }
    fs.chmodSync(skillsDir, 0o555);
    return { skillsDir, skills: staged };
}

/** Copies each command file read-only as `commands/<name>.md`; only regular files are copied, never a link's target. */
function stageCommands(commands: readonly QaapEnabledPluginCommand[], commandsDir: string): { commandsDir?: string; commands: QaapStagedPluginCommand[] } {
    const staged: QaapStagedPluginCommand[] = [];
    for (const command of commands) {
        if (staged.some(existing => existing.name === command.name) || !isRegularFile(command.file)) {
            continue;
        }
        fs.mkdirSync(commandsDir, { recursive: true, mode: 0o755 });
        const target = path.join(commandsDir, `${command.name}.md`);
        fs.copyFileSync(command.file, target);
        fs.chmodSync(target, 0o444);
        staged.push({ name: command.name, file: target });
    }
    if (staged.length === 0) {
        return { commands: staged };
    }
    fs.chmodSync(commandsDir, 0o555);
    return { commandsDir, commands: staged };
}

function isRegularFile(target: string): boolean {
    try {
        return fs.lstatSync(target).isFile();
    } catch {
        return false;
    }
}

/** Appends a turn's native flags to a harness command. Returns the command unchanged when there are none. */
export function appendQaapAgentPluginArgs(command: string, turn: QaapAgentPluginTurn | undefined): string {
    return turn?.argv ? `${command.trimEnd()}${turn.argv}` : command;
}
