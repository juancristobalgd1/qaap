// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as path from 'path';
import { ILogger } from '@theia/core/lib/common/logger';
import { nls } from '@theia/core/lib/common/nls';
import { inject, injectable, named } from '@theia/core/shared/inversify';
import { isQaapHostedEnvironment } from '@theia/qaap-adapters/lib/common/qaap-hosted-runtime';
import { isQaapTenantBackendMode } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { QAAP_BUILTIN_MARKETPLACE } from '../common/qaap-browser-plugin';
import { findQaapBuiltinPlugin } from '../common/qaap-builtin-plugins';
import { QAAP_OFFICE_FORMATS, QAAP_OFFICE_MARKETPLACE } from '../common/qaap-office-apps';
import { listBuiltinPlugins } from './qaap-builtin-plugins';
import {
    parseQaapMarketplace,
    QAAP_MARKETPLACE_MANIFEST_PATH,
    QaapParsedMarketplace,
    QaapPluginSource,
    normalizeQaapPluginRef,
} from '../common/qaap-plugin-manifest';
import { classifyQaapMarketplaceSource } from '../common/qaap-marketplace-source';
import {
    QAAP_PLUGIN_BUILT_IN_MARKETPLACES,
    QAAP_PLUGIN_CATALOG_MAX_AGE_MS,
    QAAP_PLUGIN_ERROR_CODES,
    QaapInstalledPluginDTO,
    QaapPluginCapabilitiesDTO,
    QaapPluginCatalogEntryDTO,
    QaapPluginCatalogQuery,
    QaapPluginCatalogTab,
    QaapPluginError,
    QaapPluginErrorCode,
    QaapPluginMarketplaceDTO,
    QAAP_PLUGIN_ID_SEPARATOR,
} from '../common/qaap-plugin-types';
import { QaapPluginGithubClient } from './qaap-plugin-github';
import {
    digestLocalMarketplaceText,
    readLocalMarketplaceText,
    resolveLocalMarketplaceRoot,
} from './qaap-plugin-local-source';
import { QaapPluginGithubTokenResolver } from './qaap-plugin-github-token';
import { QaapPluginMessages } from './qaap-plugin-messages';
import { qaapPluginIconUrl } from './qaap-plugin-icons';
import { officeAppInstalledRecord } from './qaap-office-apps';
import {
    QaapInstalledPluginRecord,
    QaapPluginCatalogRecord,
    QaapPluginMarketplaceRecord,
    QaapPluginMarketplaceSource,
    QaapPluginStore,
} from './qaap-plugin-store';

/** Where a marketplace's catalog was read: a GitHub commit, or a directory on the local backend's disk. */
type QaapCatalogOrigin =
    | { readonly kind: 'github'; readonly repo: string; readonly sha: string }
    | { readonly kind: 'directory'; readonly root: string };

/** One read of a marketplace: the origin it came from, the pin of that read, and the parsed catalog. */
interface QaapMarketplaceSnapshot {
    readonly origin: QaapCatalogOrigin;
    readonly sha: string;
    readonly parsed: QaapParsedMarketplace;
}

/** Marketplaces, catalogs and the catalog view. A GitHub marketplace is read at one pinned commit. */
@injectable()
export class QaapPluginCatalogService {

    @inject(ILogger) @named('qaap-plugins:catalog-service')
    protected readonly logger: ILogger;

    @inject(QaapPluginStore)
    protected readonly store: QaapPluginStore;

    @inject(QaapPluginGithubClient)
    protected readonly github: QaapPluginGithubClient;

    @inject(QaapPluginGithubTokenResolver)
    protected readonly tokens: QaapPluginGithubTokenResolver;

    /** The owner's marketplaces, built-ins first. Built-ins are created on first sight, never removed. */
    listMarketplaces(owner: string): QaapPluginMarketplaceDTO[] {
        return this.ensureBuiltIns(owner).map(record => this.toMarketplaceDto(record));
    }

    /**
     * Adds a marketplace: a GitHub repository (read once at the requested ref) or, on a local backend only, a
     * directory on disk. The marketplace is stored only when its catalog parses and its name is free and not reserved.
     */
    async addMarketplace(owner: string, source: string, ref: string | undefined): Promise<QaapPluginMarketplaceDTO> {
        const classified = classifyQaapMarketplaceSource(source);
        if (classified === 'unsupported-host') {
            throw new QaapPluginError('unsupported-host', 'Only GitHub repositories are supported for now.');
        }
        if (typeof classified === 'string') {
            throw new QaapPluginError('invalid-input', 'Enter owner/repo, a https://github.com/owner/repo address or an absolute path.');
        }
        const normalizedRef = ref === undefined || ref === '' ? undefined : normalizeQaapPluginRef(ref);
        if (ref !== undefined && ref !== '' && normalizedRef === undefined) {
            throw new QaapPluginError('invalid-input', 'The branch, tag or commit is not valid.');
        }
        this.ensureBuiltIns(owner);
        let sourceRecord: QaapPluginMarketplaceSource;
        if (classified.kind === 'directory') {
            if (!this.localSourcesAllowed()) {
                throw new QaapPluginError('local-sources-disabled', 'Local directories are not available on this backend.');
            }
            if (normalizedRef !== undefined) {
                throw new QaapPluginError('invalid-input', 'A local directory has no branch, tag or commit.');
            }
            sourceRecord = { directory: resolveLocalMarketplaceRoot(classified.path) };
        } else {
            sourceRecord = { repo: classified.repo, ref: normalizedRef ?? classified.ref };
        }
        const snapshot = await this.readMarketplace(owner, sourceRecord);
        const name = snapshot.parsed.name;
        if (this.isBuiltInName(name)) {
            throw new QaapPluginError('reserved-name', 'That name belongs to a built-in marketplace.');
        }
        if (this.store.getMarketplace(owner, name)) {
            throw new QaapPluginError('marketplace-exists', 'A marketplace with that name is already added.');
        }
        const record: QaapPluginMarketplaceRecord = {
            owner,
            name,
            source: sourceRecord,
            enabled: true,
            builtIn: false,
            tab: 'personal',
            catalog: this.toCatalog(snapshot.parsed, snapshot.origin),
            catalogSha: snapshot.sha,
            refreshedAt: Date.now(),
        };
        this.store.putMarketplace(record);
        return this.toMarketplaceDto(record);
    }

    /** `true` when this backend may read marketplaces and plugins from the local disk: a single-user local backend only. */
    localSourcesAllowed(): boolean {
        return !isQaapHostedEnvironment() && !isQaapTenantBackendMode();
    }

    /** What the owner may do on this backend, for the Add marketplace dialog. */
    capabilities(): QaapPluginCapabilitiesDTO {
        return { localSources: this.localSourcesAllowed() };
    }

    /** Removes a user-added marketplace. Installed plugins stay installed; only the catalog goes. */
    removeMarketplace(owner: string, name: string): void {
        this.ensureBuiltIns(owner);
        const record = this.store.getMarketplace(owner, name);
        if (!record) {
            throw new QaapPluginError('not-found', 'Unknown marketplace.');
        }
        if (record.builtIn) {
            throw new QaapPluginError('reserved-name', 'A built-in marketplace can be disabled but not removed.');
        }
        this.store.deleteMarketplace(owner, name);
    }

    setMarketplaceEnabled(owner: string, name: string, enabled: boolean): QaapPluginMarketplaceDTO {
        const record = this.requireMarketplace(owner, name);
        const updated: QaapPluginMarketplaceRecord = { ...record, enabled };
        this.store.putMarketplace(updated);
        return this.toMarketplaceDto(updated);
    }

    /**
     * Re-reads a marketplace at the current commit of its ref. On failure the previous catalog stays and the failure
     * is recorded on the marketplace as a stable code (`error`), then the error is thrown to the caller. The diagnostic
     * text goes to the log only.
     */
    async refreshMarketplace(owner: string, name: string): Promise<QaapPluginMarketplaceDTO> {
        const record = this.requireMarketplace(owner, name);
        try {
            const snapshot = await this.readMarketplace(owner, record.source);
            if (snapshot.parsed.name !== record.name) {
                throw new QaapPluginError('name-mismatch', 'The marketplace now declares another name.');
            }
            const updated: QaapPluginMarketplaceRecord = {
                ...record,
                catalog: this.toCatalog(snapshot.parsed, snapshot.origin),
                catalogSha: snapshot.sha,
                refreshedAt: Date.now(),
                error: undefined,
            };
            this.store.putMarketplace(updated);
            return this.toMarketplaceDto(updated);
        } catch (error) {
            const code: QaapPluginErrorCode = error instanceof QaapPluginError ? error.code : 'refresh-failed';
            this.logger.error(`Refreshing marketplace ${name} failed (${code}): ${error instanceof Error ? error.message : String(error)}`);
            this.store.putMarketplace({ ...record, error: code });
            throw error;
        }
    }

    /**
     * The catalog of the owner's enabled marketplaces, optionally narrowed by tab and by a text query. Stale or
     * never-read marketplaces are refreshed first; one failing marketplace is recorded on itself and does not
     * hide the others.
     */
    async getCatalog(owner: string, query: QaapPluginCatalogQuery = {}): Promise<QaapPluginCatalogEntryDTO[]> {
        this.ensureBuiltIns(owner);
        const now = Date.now();
        for (const record of this.store.listMarketplaces(owner)) {
            if (!record.enabled || (record.refreshedAt !== undefined && now - record.refreshedAt < QAAP_PLUGIN_CATALOG_MAX_AGE_MS)) {
                continue;
            }
            try {
                await this.refreshMarketplace(owner, record.name);
            } catch {
                // Recorded on the marketplace by refreshMarketplace; the rest of the catalog still answers.
            }
        }
        const installed = new Map(this.store.listInstalled(owner).map(plugin => [plugin.id, plugin]));
        const needle = query.q?.trim().toLowerCase() ?? '';
        const entries: QaapPluginCatalogEntryDTO[] = query.tab === undefined || query.tab === 'public' || query.tab === 'community'
            ? [
                ...this.builtinPlugins(owner).map(plugin => this.toBuiltinEntryDto(plugin)),
                ...this.officeApps(owner).map(plugin => this.toOfficeEntryDto(plugin)),
            ].filter(entry => !needle || matchesQuery(entry, needle))
            : [];
        for (const record of this.store.listMarketplaces(owner)) {
            if (!record.enabled || (query.tab !== undefined && record.tab !== query.tab)) {
                continue;
            }
            for (const plugin of record.catalog) {
                const id = `${plugin.name}${QAAP_PLUGIN_ID_SEPARATOR}${record.name}`;
                const entry = this.toEntryDto(plugin, record.name, installed.get(id));
                if (!needle || matchesQuery(entry, needle)) {
                    entries.push(entry);
                }
            }
        }
        return entries;
    }

    /** The owner's installed plugins. */
    listInstalled(owner: string): QaapInstalledPluginDTO[] {
        const installed = this.store.listInstalled(owner).filter(plugin =>
            plugin.marketplace !== QAAP_OFFICE_MARKETPLACE && plugin.marketplace !== QAAP_BUILTIN_MARKETPLACE,
        );
        return [...this.builtinPlugins(owner), ...this.officeApps(owner), ...installed].map(plugin => this.toInstalledDto(plugin));
    }

    protected builtinPlugins(owner: string): QaapInstalledPluginRecord[] {
        return listBuiltinPlugins(owner, id => this.store.getInstalled(owner, id));
    }

    protected toBuiltinEntryDto(plugin: QaapInstalledPluginRecord): QaapPluginCatalogEntryDTO {
        const { id, name, marketplace, version, sha, enabled, installedAt } = plugin;
        const manifestAuthor = plugin.manifest.details?.manifest?.author;
        const author = typeof manifestAuthor === 'string' && manifestAuthor.trim() ? manifestAuthor : 'Qaaq';
        const descriptor = findQaapBuiltinPlugin(id);
        const category = descriptor?.exclusiveGroup
            ? nls.localize('qaap/plugins/builtInDriversCategory', 'Built-in drivers')
            : nls.localize('qaap/plugins/builtInToolsCategory', 'Built-in tools');
        return {
            id, name, marketplace, version,
            description: plugin.manifest.description ?? '',
            author,
            category,
            keywords: [...(descriptor?.keywords ?? [])],
            iconUrl: qaapPluginIconUrl(name, marketplace, undefined),
            installable: false,
            bundled: true,
            installed: { version, sha, enabled, installedAt },
        };
    }

    protected officeApps(owner: string): QaapInstalledPluginRecord[] {
        return Object.keys(QAAP_OFFICE_FORMATS).flatMap(name => {
            const id = `${name}@${QAAP_OFFICE_MARKETPLACE}`;
            const app = officeAppInstalledRecord(owner, id, this.store.getInstalled(owner, id));
            return app ? [app] : [];
        });
    }

    protected toOfficeEntryDto(plugin: QaapInstalledPluginRecord): QaapPluginCatalogEntryDTO {
        const { id, name, marketplace, version, sha, enabled, installedAt } = plugin;
        return {
            id, name, marketplace, version,
            description: plugin.manifest.description ?? '',
            author: 'Qaaq',
            category: nls.localize('qaap/plugins/officeAppsCategory', 'Office apps'),
            keywords: [QAAP_OFFICE_FORMATS[name as keyof typeof QAAP_OFFICE_FORMATS]],
            iconUrl: qaapPluginIconUrl(name, marketplace, undefined),
            installable: false,
            bundled: true,
            installed: { version, sha, enabled, installedAt },
        };
    }

    /** Built-in marketplaces the owner does not have yet are added with their default enabled state. */
    protected ensureBuiltIns(owner: string): QaapPluginMarketplaceRecord[] {
        for (const builtIn of QAAP_PLUGIN_BUILT_IN_MARKETPLACES) {
            if (!this.store.getMarketplace(owner, builtIn.name)) {
                this.store.putMarketplace({
                    owner,
                    name: builtIn.name,
                    source: { repo: builtIn.repo },
                    enabled: builtIn.enabled,
                    builtIn: true,
                    tab: builtIn.tab,
                    catalog: [],
                });
            }
        }
        return this.store.listMarketplaces(owner);
    }

    protected requireMarketplace(owner: string, name: string): QaapPluginMarketplaceRecord {
        this.ensureBuiltIns(owner);
        const record = this.store.getMarketplace(owner, name);
        if (!record) {
            throw new QaapPluginError('not-found', 'Unknown marketplace.');
        }
        return record;
    }

    /** Reads `.claude-plugin/marketplace.json`: at the commit `source.ref` points to now, or from the local directory. */
    protected async readMarketplace(owner: string, source: QaapPluginMarketplaceSource): Promise<QaapMarketplaceSnapshot> {
        if (source.directory !== undefined) {
            if (!this.localSourcesAllowed()) {
                throw new QaapPluginError('local-sources-disabled', 'Local directories are not available on this backend.');
            }
            const text = readLocalMarketplaceText(source.directory);
            return {
                origin: { kind: 'directory', root: source.directory },
                sha: digestLocalMarketplaceText(text),
                parsed: this.parseMarketplace(text),
            };
        }
        const token = this.tokens.resolve(owner);
        const sha = await this.github.resolveCommit(source.repo, source.ref, token);
        const text = await this.github.readFile(source.repo, sha, QAAP_MARKETPLACE_MANIFEST_PATH, token);
        if (text === undefined) {
            throw new QaapPluginError('invalid-manifest', 'The repository has no .claude-plugin/marketplace.json.');
        }
        return { origin: { kind: 'github', repo: source.repo, sha }, sha, parsed: this.parseMarketplace(text) };
    }

    protected parseMarketplace(text: string): QaapParsedMarketplace {
        let json: unknown;
        try {
            json = JSON.parse(text);
        } catch {
            throw new QaapPluginError('invalid-manifest', 'The marketplace is not valid JSON.');
        }
        const result = parseQaapMarketplace(json);
        if (!result.value) {
            throw new QaapPluginError('invalid-manifest', result.errors[0] ?? 'The marketplace is not valid.');
        }
        return result.value;
    }

    /**
     * Catalog records of a parsed marketplace. A relative source becomes a pinned GitHub source inside the marketplace
     * repository at the marketplace's commit, or a directory inside the marketplace's own directory.
     */
    protected toCatalog(parsed: QaapParsedMarketplace, origin: QaapCatalogOrigin): QaapPluginCatalogRecord[] {
        return parsed.plugins.map(plugin => ({
            name: plugin.name,
            description: plugin.description,
            version: plugin.version,
            author: plugin.author,
            category: plugin.category,
            keywords: plugin.keywords,
            license: plugin.license,
            homepage: plugin.homepage,
            iconUrl: plugin.iconUrl,
            strict: plugin.strict,
            source: this.resolveSource(plugin.source, origin),
            manifest: plugin.manifest,
        }));
    }

    protected resolveSource(source: QaapPluginSource, origin: QaapCatalogOrigin): QaapPluginSource {
        if (source.kind === 'relative') {
            return origin.kind === 'github'
                ? { kind: 'github', repo: origin.repo, sha: origin.sha, path: source.path }
                : { kind: 'local', root: origin.root, path: path.join(origin.root, ...source.path.split('/').filter(Boolean)) };
        }
        return source;
    }

    protected toEntryDto(plugin: QaapPluginCatalogRecord, marketplace: string, installed: QaapInstalledPluginRecord | undefined): QaapPluginCatalogEntryDTO {
        const installable = plugin.source.kind === 'github' || plugin.source.kind === 'local';
        return {
            id: `${plugin.name}${QAAP_PLUGIN_ID_SEPARATOR}${marketplace}`,
            name: plugin.name,
            marketplace,
            description: plugin.description ?? '',
            version: plugin.version,
            author: plugin.author,
            category: plugin.category,
            keywords: plugin.keywords.length ? plugin.keywords : undefined,
            license: plugin.license,
            homepage: plugin.homepage,
            iconUrl: qaapPluginIconUrl(plugin.name, marketplace, plugin.iconUrl),
            installable,
            reason: installable ? undefined : 'unsupported-source',
            installed: installed ? { version: installed.version, sha: installed.sha, enabled: installed.enabled, installedAt: installed.installedAt } : undefined,
        };
    }

    protected toInstalledDto(plugin: QaapInstalledPluginRecord): QaapInstalledPluginDTO {
        const entry = this.store.getMarketplace(plugin.owner, plugin.marketplace)?.catalog.find(item => item.name === plugin.name);
        return {
            id: plugin.id,
            name: plugin.name,
            marketplace: plugin.marketplace,
            version: plugin.version,
            sha: plugin.sha,
            enabled: plugin.enabled,
            installedAt: plugin.installedAt,
            license: plugin.manifest.license,
            description: plugin.manifest.description,
            iconUrl: qaapPluginIconUrl(plugin.name, plugin.marketplace, entry?.iconUrl),
            apps: plugin.manifest.apps?.map(({ id, title }) => ({ id, title })),
            ...(plugin.marketplace === QAAP_OFFICE_MARKETPLACE || plugin.marketplace === QAAP_BUILTIN_MARKETPLACE ? { bundled: true } : {}),
            components: { skills: plugin.components.skills, commands: plugin.components.commands },
            unsupportedComponents: plugin.unsupported,
        };
    }

    protected toMarketplaceDto(record: QaapPluginMarketplaceRecord): QaapPluginMarketplaceDTO {
        const source = record.source;
        return {
            name: record.name,
            source: source.directory !== undefined ? source.directory : source.ref ? `${source.repo}@${source.ref}` : source.repo,
            enabled: record.enabled,
            builtIn: record.builtIn,
            tab: record.tab as QaapPluginCatalogTab,
            lastRefreshedAt: record.refreshedAt,
            error: record.error === undefined ? undefined : QaapPluginMessages.of(storedRefreshErrorCode(record.error)),
        };
    }

    protected isBuiltInName(name: string): boolean {
        return name === QAAP_OFFICE_MARKETPLACE
            || name === QAAP_BUILTIN_MARKETPLACE
            || QAAP_PLUGIN_BUILT_IN_MARKETPLACES.some(builtIn => builtIn.name === name);
    }
}

/** The code a refresh stored. Rows written before codes were stored hold a message, which maps to `refresh-failed`. */
function storedRefreshErrorCode(stored: string): QaapPluginErrorCode {
    return (QAAP_PLUGIN_ERROR_CODES as ReadonlyArray<string>).includes(stored) ? stored as QaapPluginErrorCode : 'refresh-failed';
}

function matchesQuery(entry: QaapPluginCatalogEntryDTO, needle: string): boolean {
    return [entry.name, entry.description, entry.category ?? '', ...(entry.keywords ?? [])]
        .some(text => text.toLowerCase().includes(needle));
}
