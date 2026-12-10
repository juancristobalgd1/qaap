// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { parseSkillFile, validateSkillDescription } from '@theia/ai-core/lib/common/skill';
import { extractArchive, QaapArchiveEntry } from '@theia/qaap-archive/lib/node/safe-archive-extractor';
import {
    isValidQaapPluginName,
    parseQaapPluginManifest,
    QAAP_PLUGIN_MANIFEST_CANDIDATES,
    QaapParsedPluginManifest,
    QaapPluginSource,
} from '../common/qaap-plugin-manifest';
import { QaapPluginError, QAAP_PLUGIN_ID_SEPARATOR } from '../common/qaap-plugin-types';
import { QaapPluginCatalogService } from './qaap-plugin-catalog-service';
import { QAAP_PLUGIN_MAX_DOWNLOAD_BYTES, QaapPluginGithubClient } from './qaap-plugin-github';
import { QaapPluginGithubTokenResolver } from './qaap-plugin-github-token';
import { QaapInstalledPluginRecord, QaapPluginCatalogRecord, QaapPluginMarketplaceRecord, QaapPluginStore } from './qaap-plugin-store';
import {
    resolveQaapPluginCacheDirectory,
    resolveQaapPluginTempDirectory,
    resolveQaapPluginUserRoot,
} from './qaap-plugin-storage';

/** Files a plugin may have at the top of its root, that this build never runs; removed from the installed copy. */
const UNSUPPORTED_ROOT_ENTRIES: ReadonlyArray<string> = ['.mcp.json', '.lsp.json', 'hooks', 'agents', 'bin'];
/** Commands and skills per plugin; more is refused rather than copied. */
const MAX_FILES = 2000;
/** Unpacked size of the plugin's own files. */
const MAX_UNPACKED_BYTES = 20 * 1024 * 1024;
/** Whole-archive bound for entries outside the plugin (they are read but never written). */
const MAX_ARCHIVE_TOTAL_BYTES = 256 * 1024 * 1024;
const COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9-_.]{0,63}$/;

/** What {@link QaapPluginInstaller} needs of the owner's state to decide an install. */
interface InstallTarget {
    readonly marketplace: QaapPluginMarketplaceRecord;
    readonly entry: QaapPluginCatalogRecord;
}

/**
 * Installs, updates and removes plugins. A plugin is downloaded at a pinned commit, extracted only from its own
 * directory into a scratch area, validated, and moved into `cache/<marketplace>/<plugin>/<sha12>/` with a rename.
 * Symlinks, hard links and entries that escape the plugin are refused. Operations of one owner run one at a time.
 */
@injectable()
export class QaapPluginInstaller {

    @inject(QaapPluginStore)
    protected readonly store: QaapPluginStore;

    @inject(QaapPluginCatalogService)
    protected readonly catalog: QaapPluginCatalogService;

    @inject(QaapPluginGithubClient)
    protected readonly github: QaapPluginGithubClient;

    @inject(QaapPluginGithubTokenResolver)
    protected readonly tokens: QaapPluginGithubTokenResolver;

    /** Last operation queued per owner; each new operation waits for it. */
    protected readonly queues = new Map<string, Promise<unknown>>();

    /** Installs the catalog entry `id` (`<plugin>@<marketplace>`) at the commit its marketplace snapshot pins. */
    install(owner: string, id: string): Promise<QaapInstalledPluginRecord> {
        return this.serialize(owner, async () => {
            const { name, marketplace } = parsePluginId(id);
            if (this.store.getInstalled(owner, id)) {
                throw new QaapPluginError('already-installed', 'This plugin is already installed.');
            }
            const target = this.findTarget(owner, name, marketplace);
            const record = await this.materialize(owner, target, false);
            this.store.putInstalled(record);
            return record;
        });
    }

    /**
     * Re-reads the marketplace, then installs the newest commit of the plugin if it differs from the installed one.
     * The new copy is complete before the row moves to it; the old copy is removed afterwards.
     */
    update(owner: string, id: string): Promise<QaapInstalledPluginRecord> {
        return this.serialize(owner, async () => {
            const current = this.requireInstalled(owner, id);
            const { name, marketplace } = parsePluginId(id);
            await this.catalog.refreshMarketplace(owner, marketplace);
            const target = this.findTarget(owner, name, marketplace);
            const record = await this.materialize(owner, target, true);
            if (record.sha === current.sha) {
                return current;
            }
            this.store.putInstalled(record);
            if (current.path !== record.path) {
                this.removeCopy(owner, current.path);
            }
            return record;
        });
    }

    setEnabled(owner: string, id: string, enabled: boolean): Promise<QaapInstalledPluginRecord> {
        return this.serialize(owner, async () => {
            const current = this.requireInstalled(owner, id);
            const updated: QaapInstalledPluginRecord = { ...current, enabled };
            this.store.putInstalled(updated);
            return updated;
        });
    }

    /** Removes the row first, then the copy: a crash in between leaves an orphan directory, never a row without files. */
    uninstall(owner: string, id: string): Promise<void> {
        return this.serialize(owner, async () => {
            const current = this.requireInstalled(owner, id);
            this.store.deleteInstalled(owner, id);
            this.removeCopy(owner, current.path);
        });
    }

    protected requireInstalled(owner: string, id: string): QaapInstalledPluginRecord {
        const record = this.store.getInstalled(owner, id);
        if (!record) {
            throw new QaapPluginError('not-installed', 'This plugin is not installed.');
        }
        return record;
    }

    protected findTarget(owner: string, name: string, marketplaceName: string): InstallTarget {
        const marketplace = this.store.getMarketplace(owner, marketplaceName);
        if (!marketplace || !marketplace.enabled) {
            throw new QaapPluginError('not-found', 'The marketplace of this plugin is not added or is disabled.');
        }
        const entry = marketplace.catalog.find(plugin => plugin.name === name);
        if (!entry) {
            throw new QaapPluginError('not-found', 'The marketplace no longer lists this plugin.');
        }
        if (entry.source.kind !== 'github') {
            throw new QaapPluginError('unsupported-source', 'This plugin comes from a source this build cannot install yet.');
        }
        return { marketplace, entry };
    }

    /**
     * Downloads, validates and places one plugin copy. `followRef` ignores a pinned SHA of the catalog and asks GitHub
     * for the current commit of the ref (update). Returns the record to store; the caller stores it.
     */
    protected async materialize(owner: string, target: InstallTarget, followRef: boolean): Promise<QaapInstalledPluginRecord> {
        const source = target.entry.source as Extract<QaapPluginSource, { kind: 'github' }>;
        const token = this.tokens.resolve(owner);
        const sha = !followRef && source.sha ? source.sha : await this.github.resolveCommit(source.repo, source.ref, token);
        const archive = await this.github.downloadArchive(source.repo, sha, token);
        const scratch = this.makeScratchDirectory(owner);
        try {
            const pluginRoot = await this.extract(archive, scratch, source.path);
            const manifest = this.readManifest(pluginRoot, target.entry);
            const components = this.collectComponents(pluginRoot, manifest);
            const removed = this.removeUnsupportedEntries(pluginRoot);
            const destination = resolveQaapPluginCacheDirectory(owner, target.marketplace.name, target.entry.name, sha);
            this.placeCopy(pluginRoot, destination);
            return {
                owner,
                id: `${target.entry.name}${QAAP_PLUGIN_ID_SEPARATOR}${target.marketplace.name}`,
                name: target.entry.name,
                marketplace: target.marketplace.name,
                version: manifest.version ?? target.entry.version ?? 'unversioned',
                sha,
                path: destination,
                enabled: true,
                installedAt: Date.now(),
                manifest: { license: manifest.license ?? target.entry.license, description: manifest.description ?? target.entry.description },
                components,
                unsupported: [...new Set([...manifest.unsupportedComponents, ...removed])],
            };
        } finally {
            fs.rmSync(scratch, { recursive: true, force: true });
        }
    }

    /**
     * Extracts only the plugin's own directory. Every entry is checked before it is written: links are refused,
     * paths must stay inside the archive's single top directory, and the plugin is bounded in files and bytes.
     * Returns the directory of the plugin inside `scratch`.
     */
    protected async extract(archive: Buffer, scratch: string, subPath: string): Promise<string> {
        const prefix = subPath ? subPath.split('/') : [];
        let files = 0;
        let bytes = 0;
        try {
            await extractArchive(archive, scratch, {
                archive: 'tgz',
                limits: {
                    maxArchiveBytes: QAAP_PLUGIN_MAX_DOWNLOAD_BYTES,
                    maxEntries: 50_000,
                    maxEntryBytes: MAX_UNPACKED_BYTES,
                    maxTotalBytes: MAX_ARCHIVE_TOTAL_BYTES,
                },
                filter: (entry: QaapArchiveEntry): boolean => {
                    const segments = entry.path.split('/');
                    if (entry.path.startsWith('/') || segments.some(segment => segment === '..')) {
                        throw new QaapPluginError('invalid-archive', 'The plugin archive contains an unsafe path.');
                    }
                    const [, ...inner] = segments;
                    if (inner.length === 0 || !startsWithSegments(inner, prefix)) {
                        // Outside the plugin (e.g. another plugin of a monorepo marketplace): never written,
                        // so a link there must not block this plugin.
                        return false;
                    }
                    if (entry.type === 'link' || entry.type === 'symlink') {
                        throw new QaapPluginError('invalid-archive', 'The plugin contains a link.');
                    }
                    if (entry.type === 'file') {
                        files += 1;
                        bytes += entry.data.length;
                        if (files > MAX_FILES) {
                            throw new QaapPluginError('limit-exceeded', 'The plugin has more than 2000 files.');
                        }
                        if (bytes > MAX_UNPACKED_BYTES) {
                            throw new QaapPluginError('limit-exceeded', 'The plugin is larger than 20 MB unpacked.');
                        }
                    }
                    return true;
                },
            });
        } catch (error) {
            if (error instanceof QaapPluginError) {
                throw error;
            }
            throw new QaapPluginError('invalid-archive', 'The plugin archive could not be read safely.');
        }
        const top = fs.readdirSync(scratch).filter(entry => isDirectory(path.join(scratch, entry)));
        const root = top.length === 1 ? path.join(scratch, top[0], ...prefix) : undefined;
        if (!root || !isDirectory(root)) {
            throw new QaapPluginError('invalid-manifest', 'The plugin directory does not exist in the repository at this commit.');
        }
        return root;
    }

    /** The manifest of the plugin root, or the marketplace entry itself for `strict: false` entries. */
    protected readManifest(root: string, entry: QaapPluginCatalogRecord): QaapParsedPluginManifest {
        const candidate = QAAP_PLUGIN_MANIFEST_CANDIDATES.map(relative => path.join(root, relative)).find(file => fs.existsSync(file));
        let json: unknown;
        if (candidate) {
            try {
                json = JSON.parse(fs.readFileSync(candidate, 'utf8'));
            } catch {
                throw new QaapPluginError('invalid-manifest', 'The plugin manifest is not valid JSON.');
            }
        } else if (!entry.strict) {
            json = { ...entry.manifest, name: entry.name };
        } else {
            throw new QaapPluginError('invalid-manifest', 'The plugin has no manifest.');
        }
        const parsed = parseQaapPluginManifest(json);
        if (!parsed.value) {
            throw new QaapPluginError('invalid-manifest', parsed.errors[0] ?? 'The plugin manifest is not valid.');
        }
        if (parsed.value.name !== entry.name) {
            throw new QaapPluginError('name-mismatch', 'The plugin manifest declares another name than the marketplace.');
        }
        return parsed.value;
    }

    /** Skills (directories with a valid SKILL.md) and commands (top-level .md files) of the plugin. */
    protected collectComponents(root: string, manifest: QaapParsedPluginManifest): { skills: string[]; commands: string[] } {
        const skills: string[] = [];
        for (const skillPath of manifest.skillPaths) {
            for (const directory of this.skillDirectories(root, skillPath)) {
                const name = this.readSkillName(directory);
                if (name !== undefined && !skills.includes(name)) {
                    skills.push(name);
                }
            }
        }
        const commands: string[] = [];
        for (const commandPath of manifest.commandPaths) {
            const directory = path.join(root, commandPath);
            if (!isDirectory(directory)) {
                continue;
            }
            for (const file of fs.readdirSync(directory)) {
                const name = file.endsWith('.md') ? file.slice(0, -3) : undefined;
                if (name !== undefined && COMMAND_NAME_PATTERN.test(name) && fs.statSync(path.join(directory, file)).isFile()) {
                    commands.push(name);
                }
            }
        }
        return { skills, commands: [...new Set(commands)] };
    }

    /** A skill is the directory itself when it holds SKILL.md, otherwise each immediate subdirectory that does. */
    protected skillDirectories(root: string, skillPath: string): string[] {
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

    /** The skill's name when its SKILL.md is valid for its directory; otherwise the install fails with the reason. */
    protected readSkillName(directory: string): string | undefined {
        const content = fs.readFileSync(path.join(directory, 'SKILL.md'), 'utf8');
        const { metadata } = parseSkillFile(content);
        if (!metadata) {
            throw new QaapPluginError('invalid-manifest', `The SKILL.md in ${path.basename(directory)} has no valid frontmatter.`);
        }
        const errors = validateSkillDescription(metadata, path.basename(directory));
        if (errors.length > 0 || !isValidQaapPluginName(metadata.name)) {
            throw new QaapPluginError('invalid-manifest', `The skill ${path.basename(directory)} is not valid.`);
        }
        return metadata.name;
    }

    /** Components of the manifest that are present on disk but not supported; their entries are removed from the copy. */
    protected removeUnsupportedEntries(root: string): string[] {
        const found: string[] = [];
        for (const entry of UNSUPPORTED_ROOT_ENTRIES) {
            const target = path.join(root, entry);
            if (fs.existsSync(target)) {
                found.push(entry);
                fs.rmSync(target, { recursive: true, force: true });
            }
        }
        return found;
    }

    /** Moves the validated plugin into the cache. An existing copy of the same commit is replaced atomically. */
    protected placeCopy(from: string, to: string): void {
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
        if (fs.existsSync(to)) {
            const trash = `${to}.replaced-${randomUUID()}`;
            fs.renameSync(to, trash);
            fs.renameSync(from, to);
            fs.rmSync(trash, { recursive: true, force: true });
        } else {
            fs.renameSync(from, to);
        }
    }

    protected removeCopy(owner: string, directory: string): void {
        const cache = path.join(resolveQaapPluginUserRoot(owner), 'cache');
        const target = path.resolve(directory);
        if (!target.startsWith(cache + path.sep)) {
            throw new QaapPluginError('invalid-input', 'Refusing to remove a directory outside the plugin cache.');
        }
        fs.rmSync(target, { recursive: true, force: true });
    }

    protected makeScratchDirectory(owner: string): string {
        const parent = resolveQaapPluginTempDirectory(owner);
        fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
        const scratch = path.join(parent, randomUUID());
        fs.mkdirSync(scratch, { mode: 0o700 });
        return scratch;
    }

    /** Runs `operation` after the owner's previous operation, whatever its outcome. */
    protected serialize<T>(owner: string, operation: () => Promise<T>): Promise<T> {
        const previous = this.queues.get(owner) ?? Promise.resolve();
        const run = previous.catch(() => undefined).then(operation);
        const settled = run.catch(() => undefined);
        this.queues.set(owner, settled);
        return run;
    }
}

/** Splits `<plugin>@<marketplace>` at the last separator. */
export function parsePluginId(id: string): { name: string; marketplace: string } {
    const index = id.lastIndexOf(QAAP_PLUGIN_ID_SEPARATOR);
    const name = index > 0 ? id.slice(0, index) : '';
    const marketplace = index > 0 ? id.slice(index + 1) : '';
    if (!isValidQaapPluginName(name) || !isValidQaapPluginName(marketplace)) {
        throw new QaapPluginError('invalid-input', 'The plugin id must be <plugin>@<marketplace>.');
    }
    return { name, marketplace };
}

function startsWithSegments(segments: string[], prefix: string[]): boolean {
    return prefix.every((segment, index) => segments[index] === segment);
}

function isDirectory(target: string): boolean {
    try {
        return fs.statSync(target).isDirectory();
    } catch {
        return false;
    }
}
