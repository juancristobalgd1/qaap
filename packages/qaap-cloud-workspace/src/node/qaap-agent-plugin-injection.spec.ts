// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { type QaapEnabledPlugin, QaapInstalledPluginsReader } from '@theia/qaap-plugins/lib/node/qaap-installed-plugins-reader';
import {
    QAAP_AGENT_PLUGIN_STAGE_PREFIX,
    releaseQaapAgentPluginStages,
    removeQaapStagedPluginTree,
    sweepStaleQaapDelegationMcpConfigs,
} from './qaap-agent-delegation-launch';
import {
    appendQaapAgentPluginArgs,
    QAAP_AGENT_PLUGIN_PREAMBLE_MAX_BYTES,
    QaapAgentPluginInjection,
    QaapAgentPluginPreamble,
    QaapHarnessFlagProbe,
} from './qaap-agent-plugin-injection';

const quote = (value: string): string => `'${value}'`;

function write(file: string, content: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
}

function makePlugin(root: string, name: string, skills: Array<{ name: string; description: string }> = [{ name: 'greet', description: 'Greets people' }]): QaapEnabledPlugin {
    const pluginPath = path.join(root, 'cache', name);
    for (const skill of skills) {
        write(path.join(pluginPath, 'skills', skill.name, 'SKILL.md'), `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n# ${skill.name}\n`);
    }
    write(path.join(pluginPath, 'commands', 'hello.md'), '# hello');
    // Never staged: the plugin's hooks, MCP servers and agents.
    write(path.join(pluginPath, 'hooks', 'hooks.json'), '{}');
    write(path.join(pluginPath, '.mcp.json'), '{}');
    return {
        id: `${name}@mkt`,
        name,
        marketplace: 'mkt',
        version: '1.0.0',
        description: 'Demo plugin',
        path: pluginPath,
        skills: skills.map(skill => ({ name: skill.name, description: skill.description, directory: path.join(pluginPath, 'skills', skill.name) })),
        commands: [{ name: 'hello', file: path.join(pluginPath, 'commands', 'hello.md') }],
    };
}

function reader(plugins: QaapEnabledPlugin[]): QaapInstalledPluginsReader {
    return { listEnabled: (): QaapEnabledPlugin[] => plugins } as unknown as QaapInstalledPluginsReader;
}

function probeWith(help: string, calls: string[] = []): QaapHarnessFlagProbe {
    return Object.assign(new QaapHarnessFlagProbe(), {
        runHelp: async (file: string): Promise<string> => {
            calls.push(file);
            return help;
        },
    });
}

function injectionWith(plugins: QaapEnabledPlugin[], probe: QaapHarnessFlagProbe): QaapAgentPluginInjection {
    return Object.assign(new QaapAgentPluginInjection(), { reader: reader(plugins), probe });
}

describe('QaapAgentPluginInjection', () => {
    let root: string;
    let baseDir: string;
    let binary: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-plugin-injection-'));
        baseDir = path.join(root, '.qaap-delegation');
        fs.mkdirSync(baseDir, { mode: 0o700 });
        binary = path.join(root, 'harness');
        write(binary, '#!/bin/sh\n');
        fs.chmodSync(binary, 0o755);
    });

    afterEach(() => {
        removeQaapStagedPluginTree(root);
    });

    /** A plugin whose skills and commands sit where its manifest declares them, with no default `skills/` or `commands/`. */
    function makeCustomPathPlugin(name: string, skillDirs: Array<{ path: string; name: string }>, commandFiles: Array<{ path: string; name: string }>): QaapEnabledPlugin {
        const pluginPath = path.join(root, 'cache', name);
        for (const skill of skillDirs) {
            write(path.join(pluginPath, skill.path, 'SKILL.md'), `---\nname: ${skill.name}\ndescription: Skill ${skill.name}\n---\n# ${skill.name}\n`);
        }
        for (const command of commandFiles) {
            write(path.join(pluginPath, command.path), `# ${command.name}`);
        }
        return {
            id: `${name}@mkt`,
            name,
            marketplace: 'mkt',
            version: '1.0.0',
            path: pluginPath,
            skills: skillDirs.map(skill => ({ name: skill.name, description: `Skill ${skill.name}`, directory: path.join(pluginPath, skill.path) })),
            commands: commandFiles.map(command => ({ name: command.name, file: path.join(pluginPath, command.path) })),
        };
    }

    it('stages only the manifest, skills and commands, read-only, and removes them when the turn ends', async () => {
        const plugin = makePlugin(root, 'demo');
        const turn = await injectionWith([plugin], probeWith('')).prepareTurn({
            taskId: 'task-1', ownerLogin: 'alice', harnessId: 'codex', baseDir, quote,
        });
        const staged = turn!.plugins[0];
        const stageRoot = path.dirname(staged.dir);

        expect(path.basename(stageRoot).startsWith(QAAP_AGENT_PLUGIN_STAGE_PREFIX)).to.equal(true);
        expect(path.dirname(stageRoot)).to.equal(baseDir);
        expect(fs.readdirSync(staged.dir).sort()).to.deep.equal(['.claude-plugin', 'commands', 'skills']);
        expect(fs.readFileSync(path.join(staged.dir, '.claude-plugin', 'plugin.json'), 'utf8')).to.contain('"name":"demo"');
        expect(fs.existsSync(path.join(staged.dir, 'hooks'))).to.equal(false);
        expect(fs.existsSync(path.join(staged.dir, '.mcp.json'))).to.equal(false);
        expect(fs.existsSync(staged.skills[0].file)).to.equal(true);
        expect(fs.existsSync(path.join(staged.dir, 'commands', 'hello.md'))).to.equal(true);

        expectReadOnly(path.join(staged.dir, 'skills', 'greet', 'SKILL.md'), 0o444);
        expectReadOnly(path.join(staged.dir, 'commands', 'hello.md'), 0o444);
        expectReadOnly(path.join(staged.dir, '.claude-plugin', 'plugin.json'), 0o444);
        expectReadOnly(path.join(staged.dir, 'skills', 'greet'), 0o555);
        expectReadOnly(path.join(staged.dir, 'skills'), 0o555);
        expectReadOnly(staged.dir, 0o555);

        releaseQaapAgentPluginStages('task-1');
        expect(fs.existsSync(stageRoot)).to.equal(false);
    });

    it('prioritizes an explicitly selected enabled plugin and ignores unknown selections', async () => {
        const plugins = [makePlugin(root, 'first'), makePlugin(root, 'selected')];
        const turn = await injectionWith(plugins, probeWith('--plugin-dir')).prepareTurn({
            taskId: 'selection', ownerLogin: 'alice', harnessId: 'claude', bin: binary, baseDir, quote,
            pluginIds: ['selected@mkt', 'missing@mkt'],
        });
        expect(turn?.plugins.map(plugin => plugin.id)).to.deep.equal(['selected@mkt', 'first@mkt']);
        expect(turn?.preamble).to.include('The user selected the plugin selected. Prefer its skills: greet.');
        expect(turn?.preamble).not.to.include('missing');
    });

    it('writes nothing and returns nothing when the owner has no enabled plugins', async () => {
        const turn = await injectionWith([], probeWith('--plugin-dir')).prepareTurn({
            taskId: 'task-2', ownerLogin: 'alice', harnessId: 'claude', bin: binary, baseDir, quote,
        });
        expect(turn).to.equal(undefined);
        expect(fs.readdirSync(baseDir)).to.deep.equal([]);
        expect(appendQaapAgentPluginArgs('claude -p hi', turn)).to.equal('claude -p hi');
    });

    it('changes nothing with QAAP_PLUGINS off: no store read, no staging, no argv, no preamble', async () => {
        const previous = process.env.QAAP_PLUGINS;
        delete process.env.QAAP_PLUGINS;
        try {
            const store = { listInstalled: (): never => { throw new Error('the store must not be read with the flag off'); } };
            const real = Object.assign(new QaapInstalledPluginsReader(), { store });
            const injection = Object.assign(new QaapAgentPluginInjection(), { reader: real, probe: probeWith('--plugin-dir') });
            const turn = await injection.prepareTurn({ taskId: 'off', ownerLogin: 'alice', harnessId: 'claude', bin: binary, baseDir, quote });
            expect(turn).to.equal(undefined);
            expect(fs.readdirSync(baseDir)).to.deep.equal([]);
        } finally {
            if (previous !== undefined) {
                process.env.QAAP_PLUGINS = previous;
            }
        }
    });

    it('passes --plugin-dir per plugin to Claude and to Copilot when the probe sees the flag, with no preamble', async () => {
        const plugins = [makePlugin(root, 'demo'), makePlugin(root, 'other')];
        const claude = await injectionWith(plugins, probeWith('  --plugin-dir <path>  Load a plugin')).prepareTurn({
            taskId: 'task-3', ownerLogin: 'alice', harnessId: 'claude', bin: binary, baseDir, quote,
        });
        expect(claude!.argv).to.equal(` --plugin-dir '${claude!.plugins[0].dir}' --plugin-dir '${claude!.plugins[1].dir}'`);
        expect(claude!.preamble).to.equal(undefined);
        releaseQaapAgentPluginStages('task-3');

        const copilot = await injectionWith(plugins, probeWith('--plugin-dir <directory>')).prepareTurn({
            taskId: 'task-4', ownerLogin: 'alice', harnessId: 'copilot', bin: binary, baseDir, quote,
        });
        expect(copilot!.argv).to.contain(" --plugin-dir '");
        expect(copilot!.preamble).to.equal(undefined);
        releaseQaapAgentPluginStages('task-4');
    });

    it('falls back to the preamble for Claude when its probe does not see the flag', async () => {
        const turn = await injectionWith([makePlugin(root, 'demo')], probeWith('no such flag here')).prepareTurn({
            taskId: 'task-5', ownerLogin: 'alice', harnessId: 'claude', bin: binary, baseDir, quote,
        });
        expect(turn!.argv).to.equal('');
        expect(turn!.preamble).to.contain('Skill greet (demo): Greets people');
        expect(turn!.preamble).to.contain(path.join(turn!.plugins[0].dir, 'skills', 'greet', 'SKILL.md'));
        expect(turn!.preamble).to.contain('Command /demo:hello');
        releaseQaapAgentPluginStages('task-5');
    });

    it('wires Pi per flag: --skill for skills and --prompt-template for commands, the rest in the preamble', async () => {
        const plugin = makePlugin(root, 'demo');
        const skillsOnly = await injectionWith([plugin], probeWith('  --skill <path>  Load a skill')).prepareTurn({
            taskId: 'task-6', ownerLogin: 'alice', harnessId: 'pi', bin: binary, baseDir, quote,
        });
        expect(skillsOnly!.argv).to.equal(` --skill '${skillsOnly!.plugins[0].skillsDir}'`);
        expect(skillsOnly!.preamble).to.contain('Command /demo:hello');
        expect(skillsOnly!.preamble).to.not.contain('Skill greet');
        releaseQaapAgentPluginStages('task-6');

        const both = await injectionWith([plugin], probeWith('--skill <path>\n--prompt-template <path>')).prepareTurn({
            taskId: 'task-7', ownerLogin: 'alice', harnessId: 'pi', bin: binary, baseDir, quote,
        });
        expect(both!.argv).to.contain(' --skill ');
        expect(both!.argv).to.contain(` --prompt-template '${both!.plugins[0].commandsDir}'`);
        expect(both!.preamble).to.equal(undefined);
        releaseQaapAgentPluginStages('task-7');
    });

    it('uses the preamble only for harnesses without a native flag, and for a custom command with no detected binary', async () => {
        const probe = probeWith('--plugin-dir --skill --prompt-template');
        for (const input of [{ harnessId: 'codex', bin: binary }, { harnessId: 'claude', bin: undefined }]) {
            const turn = await injectionWith([makePlugin(root, 'demo')], probe).prepareTurn({
                taskId: 'task-8', ownerLogin: 'alice', baseDir, quote, ...input,
            });
            expect(turn!.argv).to.equal('');
            expect(turn!.preamble).to.contain('Skill greet');
            releaseQaapAgentPluginStages('task-8');
        }
    });

    it('treats a failed or missing help run as unsupported', async () => {
        const turn = await injectionWith([makePlugin(root, 'demo')], probeWith('')).prepareTurn({
            taskId: 'task-9', ownerLogin: 'alice', harnessId: 'claude', bin: binary, baseDir, quote,
        });
        expect(turn!.argv).to.equal('');
        const missing = await injectionWith([makePlugin(root, 'demo')], probeWith('--plugin-dir')).prepareTurn({
            taskId: 'task-10', ownerLogin: 'alice', harnessId: 'claude', bin: path.join(root, 'no-such-binary'), baseDir, quote,
        });
        expect(missing!.argv).to.equal('');
        releaseQaapAgentPluginStages('task-9');
        releaseQaapAgentPluginStages('task-10');
    });

    it('caches the help text per binary path and mtime, and probes again after the binary changes', async () => {
        const calls: string[] = [];
        const probe = probeWith('--plugin-dir', calls);
        expect(await probe.supports(binary, '--plugin-dir')).to.equal(true);
        expect(await probe.supports(binary, '--plugin-dir')).to.equal(true);
        expect(calls).to.have.length(1);

        const later = new Date(Date.now() + 60_000);
        fs.utimesSync(binary, later, later);
        expect(await probe.supports(binary, '--plugin-dir')).to.equal(true);
        expect(calls).to.have.length(2);
    });

    it('caps the preamble and counts what it leaves out', () => {
        const skills = Array.from({ length: 80 }, (_, index) => ({
            plugin: 'demo',
            skill: { name: `skill-${index}`, description: 'x'.repeat(200), file: `/sandbox/skill-${index}/SKILL.md` },
        }));
        const preamble = QaapAgentPluginPreamble.build(skills, []);
        expect(Buffer.byteLength(preamble!, 'utf8')).to.be.lessThanOrEqual(QAAP_AGENT_PLUGIN_PREAMBLE_MAX_BYTES);
        expect(preamble).to.match(/\+\d+ more$/);
        expect(QaapAgentPluginPreamble.build([], [])).to.equal(undefined);
    });

    it('sweeps staged plugin copies a backend left behind, but not a live turn\'s', async () => {
        const live = await injectionWith([makePlugin(root, 'demo')], probeWith('')).prepareTurn({
            taskId: 'live', ownerLogin: 'alice', harnessId: 'codex', baseDir, quote,
        });
        const stale = path.join(baseDir, `${QAAP_AGENT_PLUGIN_STAGE_PREFIX}stale`, 'demo');
        write(path.join(stale, 'skills', 'greet', 'SKILL.md'), '---\nname: greet\ndescription: old\n---\n');
        fs.chmodSync(path.join(stale, 'skills', 'greet', 'SKILL.md'), 0o444);
        fs.chmodSync(path.join(stale, 'skills', 'greet'), 0o555);
        fs.chmodSync(path.join(stale, 'skills'), 0o555);
        fs.chmodSync(stale, 0o555);
        fs.chmodSync(path.dirname(stale), 0o555);

        const removed = sweepStaleQaapDelegationMcpConfigs(baseDir, 0, { backendUid: process.getuid?.() });
        expect(removed).to.equal(1);
        expect(fs.existsSync(path.dirname(stale))).to.equal(false);
        expect(fs.existsSync(live!.plugins[0].dir)).to.equal(true);

        releaseQaapAgentPluginStages('live');
        expect(fs.existsSync(live!.plugins[0].dir)).to.equal(false);
    });

    it('stages a skill from a custom skills path given as a string, under its skill name, read-only', async () => {
        const plugin = makeCustomPathPlugin('custom', [{ path: 'my-skills/greet-dir', name: 'greet' }], []);
        const turn = await injectionWith([plugin], probeWith('')).prepareTurn({
            taskId: 'custom-1', ownerLogin: 'alice', harnessId: 'codex', baseDir, quote,
        });
        const staged = turn!.plugins[0];
        expect(fs.readdirSync(path.join(staged.dir, 'skills'))).to.deep.equal(['greet']);
        expect(fs.readFileSync(path.join(staged.dir, 'skills', 'greet', 'SKILL.md'), 'utf8'))
            .to.equal(fs.readFileSync(path.join(plugin.path, 'my-skills', 'greet-dir', 'SKILL.md'), 'utf8'));
        expectReadOnly(path.join(staged.dir, 'skills', 'greet', 'SKILL.md'), 0o444);
        expect(staged.skills[0].file).to.equal(path.join(staged.dir, 'skills', 'greet', 'SKILL.md'));
        expect(fs.existsSync(path.join(staged.dir, 'commands'))).to.equal(false);
        expect(turn!.preamble).to.contain(path.join(staged.dir, 'skills', 'greet', 'SKILL.md'));
        releaseQaapAgentPluginStages('custom-1');
    });

    it('stages every skill from an array of custom skills paths', async () => {
        const plugin = makeCustomPathPlugin('multi', [
            { path: 'alpha/alpha-skill', name: 'alpha-skill' },
            { path: 'beta/beta-skill', name: 'beta-skill' },
        ], []);
        const turn = await injectionWith([plugin], probeWith('')).prepareTurn({
            taskId: 'custom-2', ownerLogin: 'alice', harnessId: 'codex', baseDir, quote,
        });
        const staged = turn!.plugins[0];
        expect(fs.readdirSync(path.join(staged.dir, 'skills')).sort()).to.deep.equal(['alpha-skill', 'beta-skill']);
        expect(staged.skills.map(skill => skill.name)).to.deep.equal(['alpha-skill', 'beta-skill']);
        releaseQaapAgentPluginStages('custom-2');
    });

    it('stages a command from a custom commands path, and only the commands the plugin lists', async () => {
        const plugin = makeCustomPathPlugin('cmds', [], [{ path: 'cli-commands/deploy.md', name: 'deploy' }]);
        write(path.join(plugin.path, 'cli-commands', 'notes.txt'), 'not a command');
        const turn = await injectionWith([plugin], probeWith('')).prepareTurn({
            taskId: 'custom-3', ownerLogin: 'alice', harnessId: 'codex', baseDir, quote,
        });
        const staged = turn!.plugins[0];
        expect(fs.readdirSync(path.join(staged.dir, 'commands'))).to.deep.equal(['deploy.md']);
        expect(fs.readFileSync(path.join(staged.dir, 'commands', 'deploy.md'), 'utf8')).to.equal('# deploy');
        expectReadOnly(path.join(staged.dir, 'commands', 'deploy.md'), 0o444);
        expectReadOnly(path.join(staged.dir, 'commands'), 0o555);
        expect(staged.commands).to.deep.equal([{ name: 'deploy', file: path.join(staged.dir, 'commands', 'deploy.md') }]);
        expect(turn!.preamble).to.contain('Command /cmds:deploy');
        releaseQaapAgentPluginStages('custom-3');
    });

    it('matches the canonical harness ids for native flags and sends every other harness to the preamble', async () => {
        const permissive = probeWith('--plugin-dir --skill --prompt-template');
        const plugin = makePlugin(root, 'demo');
        const native: Array<[string, string]> = [['claude', '--plugin-dir'], ['copilot', '--plugin-dir'], ['pi', '--skill'], ['PI', '--skill']];
        for (const [harnessId, flag] of native) {
            const taskId = `ids-${harnessId}`;
            const turn = await injectionWith([plugin], permissive).prepareTurn({ taskId, ownerLogin: 'alice', harnessId, bin: binary, baseDir, quote });
            expect(turn!.argv, harnessId).to.contain(flag);
            releaseQaapAgentPluginStages(taskId);
        }
        for (const harnessId of ['codex', 'opencode', 'cursor', 'gemini', 'grok', 'antigravity', 'pi-agent']) {
            const taskId = `ids-${harnessId}`;
            const turn = await injectionWith([plugin], permissive).prepareTurn({ taskId, ownerLogin: 'alice', harnessId, bin: binary, baseDir, quote });
            expect(turn!.argv, harnessId).to.equal('');
            expect(turn!.preamble, harnessId).to.contain('Skill greet');
            releaseQaapAgentPluginStages(taskId);
        }
    });

    it('removes a staged tree whose files and directories are read-only, symlinks included', () => {
        const tree = path.join(root, 'readonly-tree');
        const outside = path.join(root, 'outside.txt');
        write(outside, 'keep me');
        write(path.join(tree, 'nested', 'file.md'), '# file');
        // Creating a symlink needs a privilege Windows runners often lack: the symlink case runs on POSIX only.
        if (process.platform !== 'win32') {
            fs.symlinkSync(outside, path.join(tree, 'nested', 'link.md'));
        }
        fs.chmodSync(path.join(tree, 'nested', 'file.md'), 0o444);
        fs.chmodSync(path.join(tree, 'nested'), 0o555);
        fs.chmodSync(tree, 0o555);

        removeQaapStagedPluginTree(tree);
        expect(fs.existsSync(tree)).to.equal(false);
        expect(fs.readFileSync(outside, 'utf8')).to.equal('keep me');
    });

    it('appends the native flags to the command with a single leading space', () => {
        expect(appendQaapAgentPluginArgs('claude -p  ', { plugins: [], argv: ' --plugin-dir \'/x\'' })).to.equal("claude -p --plugin-dir '/x'");
    });
});

function fileMode(file: string): number {
    return fs.statSync(file).mode & 0o777;
}

/**
 * Asserts a staged entry is read-only. POSIX: the exact mode. Windows has no exec bit and reports 0o444 for read-only
 * directories, so there only the absence of a write bit is checked.
 */
function expectReadOnly(file: string, posixMode: number): void {
    if (process.platform === 'win32') {
        expect(fileMode(file) & 0o222, file).to.equal(0);
    } else {
        expect(fileMode(file), file).to.equal(posixMode);
    }
}
