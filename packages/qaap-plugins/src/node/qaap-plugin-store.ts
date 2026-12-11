// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapSqliteConnection, QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { QaapPluginAppDTO, QaapPluginCatalogTab, QaapPluginDetailsDTO } from '../common/qaap-plugin-types';
import { QaapPluginSource } from '../common/qaap-plugin-manifest';
import { resolveQaapPluginDatabasePath } from './qaap-plugin-storage';

/**
 * Where a marketplace lives. `ref` is what the owner asked for; `sha` is the commit its catalog was last read at.
 */
/** Where a marketplace is read from: a GitHub repository (optionally at a ref) or a directory on the local backend's disk. */
export type QaapPluginMarketplaceSource =
    | { readonly repo: string; readonly ref?: string; readonly directory?: undefined }
    | { readonly directory: string; readonly repo?: undefined; readonly ref?: undefined };

/** One catalog entry as read from a marketplace, with its source resolved to a pinnable GitHub location or `unsupported`. */
export interface QaapPluginCatalogRecord {
    readonly name: string;
    readonly description?: string;
    readonly version?: string;
    readonly author?: string;
    readonly category?: string;
    readonly keywords: string[];
    readonly license?: string;
    readonly homepage?: string;
    readonly iconUrl?: string;
    readonly strict: boolean;
    readonly source: QaapPluginSource;
    readonly manifest: Record<string, unknown>;
}

export interface QaapPluginMarketplaceRecord {
    readonly owner: string;
    readonly name: string;
    readonly source: QaapPluginMarketplaceSource;
    readonly enabled: boolean;
    readonly builtIn: boolean;
    readonly tab: QaapPluginCatalogTab;
    /** Catalog as of the last successful refresh (empty before the first one). */
    readonly catalog: QaapPluginCatalogRecord[];
    /** Commit the catalog was read at (`catalog_etag` column). */
    readonly catalogSha?: string;
    readonly refreshedAt?: number;
    readonly error?: string;
}

/** What an installed plugin keeps of its manifest: the license and description, and the directories its components sit in. */
export interface QaapInstalledPluginManifest {
    readonly license?: string;
    readonly description?: string;
    /** Skill directories as the manifest declares them (relative to the plugin root); absent on rows stored before this. */
    readonly skillPaths?: string[];
    /** Command directories as the manifest declares them (relative to the plugin root); absent on rows stored before this. */
    readonly commandPaths?: string[];
    /** Metadata captured before removing unsupported files. Older installations may not have it. */
    readonly details?: QaapPluginDetailsDTO;
    readonly apps?: ReadonlyArray<QaapPluginAppDTO & { readonly entry: string }>;
}

export interface QaapInstalledPluginRecord {
    readonly owner: string;
    readonly id: string;
    readonly name: string;
    readonly marketplace: string;
    readonly version: string;
    readonly sha: string;
    /** Absolute path of the installed copy (under the owner's plugin cache). */
    readonly path: string;
    readonly enabled: boolean;
    readonly installedAt: number;
    readonly manifest: QaapInstalledPluginManifest;
    readonly components: { skills: string[]; commands: string[] };
    readonly unsupported: string[];
}

interface MarketplaceRow {
    owner: string;
    name: string;
    source_json: string;
    enabled: number;
    built_in: number;
    tab: string;
    catalog_json: string;
    catalog_etag: string | null;
    refreshed_at: number | null;
    error: string | null;
}

interface InstalledRow {
    owner: string;
    id: string;
    name: string;
    marketplace: string;
    version: string;
    sha: string;
    path: string;
    enabled: number;
    installed_at: number;
    manifest_json: string;
    components_json: string;
    unsupported_json: string;
}

/**
 * The plugin database: marketplaces and installed plugins, every query scoped by owner. It has its own SQLite
 * file (like the user MCP registry), so it never bumps the schema version of the shared Qaap stores.
 * Bound with a factory in the backend module (its constructor takes options, not injections).
 */
export class QaapPluginStore {

    protected readonly databasePath: string;
    protected readonly connections: QaapSqliteConnectionRegistry;
    protected readonly preparedConnections = new WeakSet<QaapSqliteConnection>();

    constructor(options: { databasePath?: string; connections?: QaapSqliteConnectionRegistry } = {}) {
        this.databasePath = options.databasePath ?? resolveQaapPluginDatabasePath();
        this.connections = options.connections ?? QaapSqliteConnectionRegistry.shared;
        // Opened on first use, not here: with QAAP_PLUGINS off the endpoint is constructed but must not create a file.
    }

    listMarketplaces(owner: string): QaapPluginMarketplaceRecord[] {
        const rows = this.connection().prepare('SELECT * FROM plugin_marketplaces WHERE owner = ? ORDER BY name')
            .all(owner) as unknown as MarketplaceRow[];
        return rows.map(row => this.toMarketplace(row));
    }

    getMarketplace(owner: string, name: string): QaapPluginMarketplaceRecord | undefined {
        const row = this.connection().prepare('SELECT * FROM plugin_marketplaces WHERE owner = ? AND name = ?')
            .get(owner, name) as unknown as MarketplaceRow | undefined;
        return row ? this.toMarketplace(row) : undefined;
    }

    putMarketplace(record: QaapPluginMarketplaceRecord): void {
        const connection = this.connection();
        connection.prepare(`
            INSERT INTO plugin_marketplaces
                (owner, name, source_json, enabled, built_in, tab, catalog_json, catalog_etag, refreshed_at, error)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (owner, name) DO UPDATE SET
                source_json = excluded.source_json, enabled = excluded.enabled, built_in = excluded.built_in,
                tab = excluded.tab, catalog_json = excluded.catalog_json, catalog_etag = excluded.catalog_etag,
                refreshed_at = excluded.refreshed_at, error = excluded.error
        `).run(
            record.owner, record.name, JSON.stringify(record.source), record.enabled ? 1 : 0, record.builtIn ? 1 : 0, record.tab,
            JSON.stringify(record.catalog), record.catalogSha ?? null, record.refreshedAt ?? null, record.error ?? null,
        );
        connection.afterWrite();
    }

    deleteMarketplace(owner: string, name: string): boolean {
        const connection = this.connection();
        const result = connection.prepare('DELETE FROM plugin_marketplaces WHERE owner = ? AND name = ?').run(owner, name);
        connection.afterWrite();
        return Number(result.changes) > 0;
    }

    listInstalled(owner: string): QaapInstalledPluginRecord[] {
        const rows = this.connection().prepare('SELECT * FROM installed_plugins WHERE owner = ? ORDER BY name, marketplace')
            .all(owner) as unknown as InstalledRow[];
        return rows.map(row => this.toInstalled(row));
    }

    getInstalled(owner: string, id: string): QaapInstalledPluginRecord | undefined {
        const row = this.connection().prepare('SELECT * FROM installed_plugins WHERE owner = ? AND id = ?')
            .get(owner, id) as unknown as InstalledRow | undefined;
        return row ? this.toInstalled(row) : undefined;
    }

    putInstalled(record: QaapInstalledPluginRecord): void {
        const connection = this.connection();
        connection.prepare(`
            INSERT INTO installed_plugins
                (owner, id, name, marketplace, version, sha, path, enabled, installed_at, manifest_json, components_json, unsupported_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (owner, id) DO UPDATE SET
                name = excluded.name, marketplace = excluded.marketplace, version = excluded.version, sha = excluded.sha,
                path = excluded.path, enabled = excluded.enabled, installed_at = excluded.installed_at,
                manifest_json = excluded.manifest_json, components_json = excluded.components_json,
                unsupported_json = excluded.unsupported_json
        `).run(
            record.owner, record.id, record.name, record.marketplace, record.version, record.sha, record.path,
            record.enabled ? 1 : 0, record.installedAt, JSON.stringify(record.manifest),
            JSON.stringify(record.components), JSON.stringify(record.unsupported),
        );
        connection.afterWrite();
    }

    deleteInstalled(owner: string, id: string): boolean {
        const connection = this.connection();
        const result = connection.prepare('DELETE FROM installed_plugins WHERE owner = ? AND id = ?').run(owner, id);
        connection.afterWrite();
        return Number(result.changes) > 0;
    }

    protected toMarketplace(row: MarketplaceRow): QaapPluginMarketplaceRecord {
        return {
            owner: row.owner,
            name: row.name,
            source: JSON.parse(row.source_json) as QaapPluginMarketplaceSource,
            enabled: row.enabled === 1,
            builtIn: row.built_in === 1,
            tab: row.tab as QaapPluginCatalogTab,
            catalog: JSON.parse(row.catalog_json) as QaapPluginCatalogRecord[],
            catalogSha: row.catalog_etag ?? undefined,
            refreshedAt: row.refreshed_at ?? undefined,
            error: row.error ?? undefined,
        };
    }

    protected toInstalled(row: InstalledRow): QaapInstalledPluginRecord {
        return {
            owner: row.owner,
            id: row.id,
            name: row.name,
            marketplace: row.marketplace,
            version: row.version,
            sha: row.sha,
            path: row.path,
            enabled: row.enabled === 1,
            installedAt: row.installed_at,
            manifest: JSON.parse(row.manifest_json) as QaapInstalledPluginManifest,
            components: JSON.parse(row.components_json) as { skills: string[]; commands: string[] },
            unsupported: JSON.parse(row.unsupported_json) as string[],
        };
    }

    protected connection(): QaapSqliteConnection {
        const connection = this.connections.acquire(this.databasePath);
        if (!this.preparedConnections.has(connection)) {
            connection.database.exec(SCHEMA_SQL);
            this.preparedConnections.add(connection);
        }
        return connection;
    }
}

const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS plugin_marketplaces (
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        source_json TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        built_in INTEGER NOT NULL,
        tab TEXT NOT NULL,
        catalog_json TEXT NOT NULL,
        catalog_etag TEXT,
        refreshed_at INTEGER,
        error TEXT,
        PRIMARY KEY (owner, name)
    );
    CREATE TABLE IF NOT EXISTS installed_plugins (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        marketplace TEXT NOT NULL,
        version TEXT NOT NULL,
        sha TEXT NOT NULL,
        path TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        installed_at INTEGER NOT NULL,
        manifest_json TEXT NOT NULL,
        components_json TEXT NOT NULL,
        unsupported_json TEXT NOT NULL,
        PRIMARY KEY (owner, id)
    );
`;
