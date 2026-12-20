// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { inject, injectable } from '@theia/core/shared/inversify';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { parseFrontmatter } from '@theia/ai-core/lib/common/frontmatter';
import { parseSkillFile, validateSkillDescription } from '@theia/ai-core/lib/common/skill';
import { extractArchive, QaapArchiveEntry } from '@theia/qaap-archive/lib/node/safe-archive-extractor';
import {
    isValidQaapPluginName,
    normalizeQaapPluginRelativePath,
    parseQaapPluginManifest,
    QAAP_PLUGIN_MANIFEST_CANDIDATES,
    QaapParsedPluginManifest,
    QaapPluginSource,
} from '../common/qaap-plugin-manifest';
import { QaapPluginComponentDetails, QaapPluginDetailsDTO, QaapPluginError, QAAP_PLUGIN_ID_SEPARATOR } from '../common/qaap-plugin-types';
import { QAAP_BROWSER_PLUGIN_ID, QAAP_BUILTIN_MARKETPLACE, QAAP_DIVE_PLUGIN_ID } from '../common/qaap-browser-plugin';
import { isQaapBuiltinPluginId, qaapBuiltinExclusiveSiblingIds } from '../common/qaap-builtin-plugins';
import { isQaapOfficeAppName, QAAP_OFFICE_MARKETPLACE, QAAP_OFFICE_VIEWER_ID } from '../common/qaap-office-apps';
import { builtinPluginInstalledRecord } from './qaap-builtin-plugins';
import { officeAppInstalledRecord, renderOfficeApp } from './qaap-office-apps';
import { QaapPluginCatalogService } from './qaap-plugin-catalog-service';
import { QaapPluginComponents } from './qaap-plugin-components';
import { archiveEntrySegments, isSamePath, isWithinDirectory } from './qaap-plugin-paths';
import { copyLocalPlugin, digestLocalPlugin } from './qaap-plugin-local-source';
import { QAAP_PLUGIN_MAX_DOWNLOAD_BYTES, QaapPluginGithubClient } from './qaap-plugin-github';
import { QaapPluginGithubTokenResolver } from './qaap-plugin-github-token';
import { QaapInstalledPluginManifest, QaapInstalledPluginRecord, QaapPluginCatalogRecord, QaapPluginMarketplaceRecord, QaapPluginStore } from './qaap-plugin-store';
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
const MAX_DETAILS_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CACHED_DETAILS = 50;
const MAX_APP_BYTES = 5 * 1024 * 1024;

/** What {@link QaapPluginInstaller} needs of the owner's state to decide an install. */
interface InstallTarget {
    readonly marketplace: QaapPluginMarketplaceRecord;
    readonly entry: QaapPluginCatalogRecord;
}

/** A plugin that can be placed: downloaded from GitHub at a commit, or copied from a local marketplace directory. */
type PluginSource = Extract<QaapPluginSource, { kind: 'github' | 'local' }>;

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

    details(owner: string, id: string): Promise<QaapPluginDetailsDTO> {
        return this.serialize(owner, async () => {
            const { name, marketplace } = parsePluginId(id);
            const entry = this.store.getMarketplace(owner, marketplace)?.catalog.find(plugin => plugin.name === name);
            const installed = this.getInstalled(owner, id);
            if (installed) {
                const { version, sha, enabled, installedAt } = installed;
                return {
                    ...(installed.manifest.details ?? this.readInstalledDetails(installed, entry)),
                    installed: { version, sha, enabled, installedAt },
                };
            }
            const target = this.findTarget(owner, name, marketplace);
            const source = target.entry.source as PluginSource;
            const token = this.tokens.resolve(owner);
            const sha = await this.resolveSourceSha(source, token, false);
            if (source.kind === 'local') {
                // Local plugins are cheap to read and may change at any time: no details cache.
                return this.withExtracted(owner, source, sha, token, root => this.inspectPlugin(root, target.entry, source, sha));
            }
            const cache = path.join(resolveQaapPluginUserRoot(owner), 'details');
            this.pruneDetails(cache, MAX_CACHED_DETAILS);
            const file = path.join(cache, marketplace, name, sha.slice(0, 12), 'details.json');
            try {
                const cached = JSON.parse(fs.readFileSync(file, 'utf8')) as QaapPluginDetailsDTO;
                if (cached.sha === sha && cached.source?.repo === source.repo && cached.source.path === source.path) {
                    return cached;
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) {
                    throw error;
                }
            }
            return this.withExtracted(owner, source, sha, token, (root, scratch) => {
                const details = this.inspectPlugin(root, target.entry, source, sha);
                this.pruneDetails(cache, MAX_CACHED_DETAILS - 1);
                fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
                const temporaryFile = path.join(scratch, 'details.json');
                fs.writeFileSync(temporaryFile, JSON.stringify(details), { mode: 0o600 });
                fs.renameSync(temporaryFile, file);
                return details;
            });
        });
    }

    readApp(owner: string, id: string, surfaceId: string): string {
        const installed = this.requireInstalled(owner, id);
        if (installed.marketplace === QAAP_OFFICE_MARKETPLACE) {
            if (installed.enabled && surfaceId === QAAP_OFFICE_VIEWER_ID && isQaapOfficeAppName(installed.name)) {
                const html = renderOfficeApp(installed.name);
                if (html !== undefined) {
                    return html;
                }
            }
            throw new QaapPluginError('not-found', 'This plugin app is not available.');
        }
        const app = installed.enabled ? installed.manifest.apps?.find(surface => surface.id === surfaceId) : undefined;
        const root = resolveQaapPluginCacheDirectory(owner, installed.marketplace, installed.name, installed.sha);
        const html = app && root === installed.path ? readMetadataFile(root, app.entry, MAX_APP_BYTES) : undefined;
        if (html === undefined) {
            throw new QaapPluginError('not-found', 'This plugin app is not available.');
        }
        return html;
    }

    /** Only explicit standalone HTML entries are launchable. MCP resources need a separate MCP Apps host. */
    protected collectApps(root: string, rawUi: unknown): QaapInstalledPluginManifest['apps'] {
        const surfaces = (rawUi as { surfaces?: unknown } | undefined)?.surfaces;
        if (!Array.isArray(surfaces)) {
            return undefined;
        }
        const apps: NonNullable<QaapInstalledPluginManifest['apps']>[number][] = [];
        for (const surface of surfaces.slice(0, 20)) {
            if (!surface || !isValidQaapPluginName(surface.id) || apps.some(app => app.id === surface.id)) {
                continue;
            }
            const entry = normalizeQaapPluginRelativePath(surface.entry);
            if (entry?.endsWith('.html') && !UNSUPPORTED_ROOT_ENTRIES.includes(entry.split('/')[0])
                && readMetadataFile(root, entry, MAX_APP_BYTES)) {
                const title = boundedDescription(typeof surface.title === 'string' ? surface.title : surface.title?.en);
                apps.push({ id: surface.id, title: title?.slice(0, 100) ?? surface.id, entry });
            }
        }
        return apps.length ? apps : undefined;
    }

    protected pruneDetails(cache: string, limit: number): void {
        if (!fs.existsSync(cache)) {
            return;
        }
        const files = fs.readdirSync(cache, { recursive: true, withFileTypes: true })
            .filter(entry => entry.isFile() && entry.name === 'details.json')
            .map(entry => path.join(entry.parentPath, entry.name))
            .map(file => ({ file, time: fs.statSync(file).mtimeMs }))
            .sort((a, b) => b.time - a.time);
        const oldest = Date.now() - MAX_DETAILS_AGE_MS;
        for (const [index, { file, time }] of files.entries()) {
            if (index >= limit || time < oldest) {
                fs.unlinkSync(file);
                for (let directory = path.dirname(file); directory !== cache; directory = path.dirname(directory)) {
                    try {
                        fs.rmdirSync(directory);
                    } catch {
                        break;
                    }
                }
            }
        }
    }

    /** Installs the catalog entry `id` (`<plugin>@<marketplace>`) at the commit its marketplace snapshot pins. */
    install(owner: string, id: string): Promise<QaapInstalledPluginRecord> {
        return this.serialize(owner, async () => {
            const { name, marketplace } = parsePluginId(id);
            if (this.getInstalled(owner, id)) {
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
            if (current.marketplace === QAAP_OFFICE_MARKETPLACE || current.marketplace === QAAP_BUILTIN_MARKETPLACE) {
                return current;
            }
            const { name, marketplace } = parsePluginId(id);
            await this.catalog.refreshMarketplace(owner, marketplace);
            const target = this.findTarget(owner, name, marketplace);
            // An update keeps the owner's choice: a disabled plugin stays disabled.
            const record: QaapInstalledPluginRecord = { ...await this.materialize(owner, target, true), enabled: current.enabled };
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
            if (id === QAAP_BROWSER_PLUGIN_ID) {
                // Clear legacy QaaqDive override once the user explicitly toggles the unified Qaaq Browser.
                this.store.deleteInstalled(owner, QAAP_DIVE_PLUGIN_ID);
            }
            if (enabled) {
                // Built-ins of one exclusive group (the browser drivers) switch each other off, so only one driver is
                // active at a time; each can still be disabled individually. Independent built-ins are never touched.
                for (const siblingId of qaapBuiltinExclusiveSiblingIds(id)) {
                    const sibling = this.getInstalled(owner, siblingId);
                    if (sibling && sibling.enabled) {
                        this.store.putInstalled({ ...sibling, enabled: false });
                    }
                }
            }
            return updated;
        });
    }

    /** Removes the row first, then the copy: a crash in between leaves an orphan directory, never a row without files. */
    uninstall(owner: string, id: string): Promise<void> {
        return this.serialize(owner, async () => {
            const current = this.requireInstalled(owner, id);
            if (current.marketplace === QAAP_OFFICE_MARKETPLACE || current.marketplace === QAAP_BUILTIN_MARKETPLACE) {
                throw new QaapPluginError('invalid-input', 'Bundled plugins can be disabled but cannot be uninstalled.');
            }
            this.store.deleteInstalled(owner, id);
            this.removeCopy(owner, current.path);
        });
    }

    protected requireInstalled(owner: string, id: string): QaapInstalledPluginRecord {
        const record = this.getInstalled(owner, id);
        if (!record) {
            throw new QaapPluginError('not-installed', 'This plugin is not installed.');
        }
        return record;
    }

    protected getInstalled(owner: string, id: string): QaapInstalledPluginRecord | undefined {
        let record = this.store.getInstalled(owner, id);
        if (isQaapBuiltinPluginId(id)) {
            if (id === QAAP_BROWSER_PLUGIN_ID && this.store.getInstalled(owner, QAAP_DIVE_PLUGIN_ID)?.enabled === true) {
                record = record ? { ...record, enabled: true } : undefined;
            }
            return builtinPluginInstalledRecord(owner, id, record);
        }
        return id.endsWith(`@${QAAP_OFFICE_MARKETPLACE}`) ? officeAppInstalledRecord(owner, id, record) : record;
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
        if (entry.source.kind !== 'github' && entry.source.kind !== 'local') {
            throw new QaapPluginError('unsupported-source', 'This plugin comes from a source this build cannot install yet.');
        }
        return { marketplace, entry };
    }

    /**
     * Downloads, validates and places one plugin copy. The commit is the pinned SHA of the catalog entry, which is the
     * marketplace snapshot for a relative source. `followRef` (update) asks GitHub for the current commit of the ref
     * the source names instead; a source without a ref keeps the snapshot's pinned SHA. Returns the record to store.
     */
    protected async materialize(owner: string, target: InstallTarget, followRef: boolean): Promise<QaapInstalledPluginRecord> {
        const source = target.entry.source as PluginSource;
        const token = this.tokens.resolve(owner);
        const sha = await this.resolveSourceSha(source, token, followRef);
        return this.withExtracted(owner, source, sha, token, pluginRoot => {
            const { manifest, raw } = this.readManifest(pluginRoot, target.entry);
            const details = this.inspectPlugin(pluginRoot, target.entry, source, sha, { manifest, raw });
            const apps = this.collectApps(pluginRoot, raw.ui);
            this.removeUnsupportedEntries(pluginRoot);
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
                manifest: {
                    license: manifest.license ?? target.entry.license,
                    description: manifest.description ?? target.entry.description,
                    skillPaths: manifest.skillPaths,
                    commandPaths: manifest.commandPaths,
                    details,
                    apps,
                },
                components: {
                    skills: details.skills.map(skill => skill.name),
                    commands: details.commands.map(command => command.name),
                },
                unsupported: details.unsupportedComponents,
            };
        });
    }

    /** The pin of a source: a GitHub commit, or the content digest of a local plugin (which has no commit). */
    protected async resolveSourceSha(source: PluginSource, token: string | undefined, followRef: boolean): Promise<string> {
        if (source.kind === 'local') {
            return digestLocalPlugin(source.root, source.path);
        }
        return (followRef && source.ref ? undefined : source.sha) ?? this.github.resolveCommit(source.repo, source.ref, token);
    }

    protected async withExtracted<T>(owner: string, source: PluginSource, sha: string, token: string | undefined,
        use: (root: string, scratch: string) => T): Promise<T> {
        if (source.kind === 'local') {
            const scratch = this.makeScratchDirectory(owner);
            try {
                const root = path.join(scratch, 'plugin');
                fs.mkdirSync(root, { mode: 0o700 });
                return use(copyLocalPlugin(source.root, source.path, root), scratch);
            } finally {
                fs.rmSync(scratch, { recursive: true, force: true });
            }
        }
        const archive = await this.github.downloadArchive(source.repo, sha, token);
        const scratch = this.makeScratchDirectory(owner);
        try {
            return use(await this.extract(archive, scratch, source.path), scratch);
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
                    // The extractor hands over the path with the platform separator, not with '/'.
                    const segments = archiveEntrySegments(entry.path);
                    if (path.isAbsolute(entry.path) || segments.some(segment => segment === '..')) {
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
        const top = fs.readdirSync(scratch).filter(entry => QaapPluginComponents.isDirectory(path.join(scratch, entry)));
        const root = top.length === 1 ? path.join(scratch, top[0], ...prefix) : undefined;
        if (!root || !QaapPluginComponents.isDirectory(root)) {
            throw new QaapPluginError('invalid-manifest', 'The plugin directory does not exist in the repository at this commit.');
        }
        return root;
    }

    /** The manifest of the plugin root, or the marketplace entry itself for `strict: false` entries. */
    protected readManifest(root: string, entry: QaapPluginCatalogRecord): { manifest: QaapParsedPluginManifest; raw: Record<string, unknown> } {
        const candidate = QAAP_PLUGIN_MANIFEST_CANDIDATES.map(relative => readMetadataFile(root, relative)).find(value => value !== undefined);
        let json: unknown;
        if (candidate !== undefined) {
            try {
                json = JSON.parse(candidate);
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
        return { manifest: parsed.value, raw: json as Record<string, unknown> };
    }

    /** Skills (directories with a valid SKILL.md) and commands (top-level .md files) of the plugin. */
    protected collectComponents(root: string, skillPaths: readonly string[], commandPaths: readonly string[]):
        Pick<QaapPluginDetailsDTO, 'skills' | 'commands'> {
        const skills = new Map<string, QaapPluginComponentDetails>();
        for (const skillPath of skillPaths) {
            for (const directory of QaapPluginComponents.skillDirectories(root, skillPath)) {
                const skill = this.readSkill(root, directory);
                if (!skills.has(skill.name)) {
                    skills.set(skill.name, skill);
                }
            }
        }
        const commands = new Map<string, QaapPluginComponentDetails>();
        for (const commandPath of commandPaths) {
            for (const { name, file } of QaapPluginComponents.commandFiles(root, commandPath)) {
                if (!commands.has(name)) {
                    const content = readMetadataFile(root, path.relative(root, file));
                    const { metadata } = parseFrontmatter<{ description?: unknown }>(content ?? '');
                    commands.set(name, { name, description: boundedDescription(metadata?.description) });
                }
            }
        }
        return { skills: [...skills.values()], commands: [...commands.values()] };
    }

    /** The skill's name when its SKILL.md is valid for its directory; otherwise the install fails with the reason. */
    protected readSkill(root: string, directory: string): QaapPluginComponentDetails {
        const content = readMetadataFile(root, path.relative(root, path.join(directory, 'SKILL.md')));
        const { metadata } = parseSkillFile(content ?? '');
        if (!metadata) {
            throw new QaapPluginError('invalid-manifest', `The SKILL.md in ${path.basename(directory)} has no valid frontmatter.`);
        }
        const errors = validateSkillDescription(metadata, path.basename(directory));
        if (errors.length > 0 || !isValidQaapPluginName(metadata.name)) {
            throw new QaapPluginError('invalid-manifest', `The skill ${path.basename(directory)} is not valid.`);
        }
        return { name: metadata.name, description: boundedDescription(metadata.description) };
    }

    protected inspectPlugin(root: string, entry: QaapPluginCatalogRecord, source: PluginSource, sha: string,
        { manifest, raw } = this.readManifest(root, entry)): QaapPluginDetailsDTO {
        const servers = new Set<string>();
        const mcpFiles = Array.isArray(raw.mcpServers) ? raw.mcpServers : [raw.mcpServers];
        addMcpServerNames(servers, raw.mcpServers);
        for (const value of ['.mcp.json', ...mcpFiles]) {
            if (typeof value !== 'string') {
                addMcpServerNames(servers, value);
                continue;
            }
            const content = readMetadataFile(root, value);
            if (content) {
                try {
                    addMcpServerNames(servers, JSON.parse(content));
                } catch {
                    // Invalid optional configuration can still be described as unsupported below.
                }
            }
        }
        const unsupported = new Set([...manifest.unsupportedComponents, ...UNSUPPORTED_ROOT_ENTRIES.filter(key => fs.existsSync(path.join(root, key)))]);
        const declaredAgents = Array.isArray(raw.agents) ? raw.agents : [raw.agents];
        const agents = new Set(QaapPluginComponents.commandFiles(root, 'agents').map(agent => path.relative(root, agent.file)));
        for (const file of declaredAgents) {
            if (typeof file === 'string' && readMetadataFile(root, file) !== undefined) {
                agents.add(path.normalize(file));
            }
        }
        return {
            manifest: {
                name: manifest.name,
                description: manifest.description ?? entry.description,
                version: manifest.version ?? entry.version,
                author: manifest.author ?? entry.author,
                homepage: manifest.homepage ?? entry.homepage,
            },
            ...this.collectComponents(root, manifest.skillPaths, manifest.commandPaths),
            mcpServers: [...servers],
            agents: agents.size,
            hooks: unsupported.has('hooks'),
            unsupportedComponents: [...unsupported],
            license: manifest.license ?? entry.license,
            sha,
            source: source.kind === 'github' ? { repo: source.repo, path: source.path } : undefined,
        };
    }

    protected readInstalledDetails(record: QaapInstalledPluginRecord, entry: QaapPluginCatalogRecord | undefined): QaapPluginDetailsDTO {
        const { name, version, path: root, manifest, sha, unsupported } = record;
        let components: Pick<QaapPluginDetailsDTO, 'skills' | 'commands'> = {
            skills: record.components.skills.map(skill => ({ name: skill })),
            commands: record.components.commands.map(command => ({ name: command })),
        };
        try {
            const expected = resolveQaapPluginCacheDirectory(record.owner, record.marketplace, record.name, sha);
            if (root === expected && fs.realpathSync(root) === root) {
                components = this.collectComponents(root, manifest.skillPaths ?? ['skills'], manifest.commandPaths ?? ['commands']);
            }
        } catch {
            // Metadata in older installations can be missing. Keep the component names from the installed record.
        }
        return {
            manifest: { name, version, description: manifest.description ?? entry?.description, author: entry?.author, homepage: entry?.homepage },
            ...components,
            mcpServers: [],
            agents: 0,
            hooks: unsupported.includes('hooks'),
            unsupportedComponents: unsupported,
            license: manifest.license ?? entry?.license,
            sha,
            source: entry?.source.kind === 'github' ? { repo: entry.source.repo, path: entry.source.path } : undefined,
        };
    }

    protected removeUnsupportedEntries(root: string): void {
        for (const entry of UNSUPPORTED_ROOT_ENTRIES) {
            fs.rmSync(path.join(root, entry), { recursive: true, force: true });
        }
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
        if (!isWithinDirectory(cache, target, { includeRoot: false })) {
            throw new QaapPluginError('invalid-input', 'Refusing to remove a directory outside the plugin cache.');
        }
        fs.rmSync(target, { recursive: true, force: true });
        // Drop the plugin and marketplace folders once empty, never the cache root itself.
        for (let parent = path.dirname(target); isWithinDirectory(cache, parent, { includeRoot: false }); parent = path.dirname(parent)) {
            try {
                fs.rmdirSync(parent);
            } catch {
                break;
            }
        }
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
        void settled.then(() => {
            if (this.queues.get(owner) === settled) {
                this.queues.delete(owner);
            }
        });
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

function boundedDescription(value: unknown): string | undefined {
    return typeof value === 'string' ? value.trim().slice(0, 1000) || undefined : undefined;
}

function readMetadataFile(root: string, relative: string, maxBytes = MAX_UNPACKED_BYTES): string | undefined {
    const file = path.resolve(root, relative);
    if (path.isAbsolute(relative) || !isWithinDirectory(root, file, { includeRoot: false })) {
        return undefined;
    }
    try {
        const realRoot = fs.realpathSync(root);
        const realFile = fs.realpathSync(file);
        if (!isSamePath(realFile, path.join(realRoot, path.relative(root, file)))) {
            return undefined;
        }
        const stat = fs.statSync(realFile);
        return stat.isFile() && stat.size <= maxBytes ? fs.readFileSync(realFile, 'utf8') : undefined;
    } catch {
        return undefined;
    }
}

function addMcpServerNames(result: Set<string>, value: unknown): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return;
    }
    const record = value as Record<string, unknown>;
    const servers = record.mcpServers && typeof record.mcpServers === 'object' ? record.mcpServers : record;
    for (const [key, config] of Object.entries(servers)) {
        if (config && typeof config === 'object' && !Array.isArray(config) && /^[\w.-]{1,100}$/.test(key)) {
            result.add(key);
        }
    }
}
