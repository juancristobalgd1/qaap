// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Base path of the plugin HTTP API, served by the backend that runs the owner's workspace. */
export const QAAP_PLUGINS_API_PATH = '/qaap/api/plugins';

/** Environment switch: `1` or `true` turns the feature on. Off (the default) answers every route with 404. */
export const QAAP_PLUGINS_FLAG_ENV = 'QAAP_PLUGINS';

/** Separator of a plugin id: `<pluginName>@<marketplaceName>`. */
export const QAAP_PLUGIN_ID_SEPARATOR = '@';

/** Catalog tabs a marketplace can be shown under. */
export const QAAP_PLUGIN_CATALOG_TABS: ReadonlyArray<'public' | 'community' | 'personal'> = ['public', 'community', 'personal'];
export type QaapPluginCatalogTab = typeof QAAP_PLUGIN_CATALOG_TABS[number];

export interface QaapPluginBuiltInMarketplace {
    readonly name: string;
    readonly repo: string;
    readonly enabled: boolean;
    readonly tab: QaapPluginCatalogTab;
}

/** Marketplaces every owner starts with. Their names are reserved: a user cannot add a marketplace under them. */
export const QAAP_PLUGIN_BUILT_IN_MARKETPLACES: ReadonlyArray<QaapPluginBuiltInMarketplace> = [
    { name: 'claude-plugins-official', repo: 'anthropics/claude-plugins-official', enabled: true, tab: 'public' },
    { name: 'claude-plugins-community', repo: 'anthropics/claude-plugins-community', enabled: false, tab: 'community' },
];

/**
 * Stable, secret-free error codes. Callers branch on `code`; `message` is for the person. `refresh-failed` is what a
 * marketplace refresh stores for any failure that has no code of its own.
 */
export const QAAP_PLUGIN_ERROR_CODES = [
    'unauthorized',
    'api-token',
    'cross-site',
    'json-required',
    'not-found',
    'invalid-input',
    'marketplace-exists',
    'reserved-name',
    'unsupported-host',
    'unsupported-source',
    'local-sources-disabled',
    'invalid-manifest',
    'name-mismatch',
    'fetch-failed',
    'limit-exceeded',
    'not-installed',
    'already-installed',
    'invalid-archive',
    'refresh-failed',
] as const;
export type QaapPluginErrorCode = typeof QAAP_PLUGIN_ERROR_CODES[number];

/** Error body of every non-2xx answer of the plugin API. */
export interface QaapPluginErrorBody {
    readonly error: QaapPluginErrorCode;
    readonly message: string;
}

/** What this backend lets the owner do, sent with the marketplace list. */
export interface QaapPluginCapabilitiesDTO {
    /** Local directory and marketplace.json sources. Only a single-user local backend (desktop or local dev) has them. */
    readonly localSources: boolean;
}

/** A marketplace as the owner sees it. */
export interface QaapPluginMarketplaceDTO {
    readonly name: string;
    /** Display form of the source: `owner/repo` with an optional `@ref`. */
    readonly source: string;
    readonly enabled: boolean;
    readonly builtIn: boolean;
    readonly tab: QaapPluginCatalogTab;
    readonly lastRefreshedAt?: number;
    /** Localized reason the last refresh failed; the catalog of the last good refresh is kept. */
    readonly error?: string;
}

/** The state of an installed plugin, as shown on a catalog entry. */
export interface QaapPluginInstalledStateDTO {
    readonly version: string;
    readonly sha: string;
    readonly enabled: boolean;
    readonly installedAt: number;
}

/** One plugin of a marketplace catalog. */
export interface QaapPluginCatalogEntryDTO {
    readonly id: string;
    readonly name: string;
    readonly marketplace: string;
    readonly description: string;
    readonly version?: string;
    readonly author?: string;
    readonly category?: string;
    readonly keywords?: string[];
    readonly license?: string;
    readonly homepage?: string;
    readonly iconUrl?: string;
    readonly installable: boolean;
    readonly reason?: 'unsupported-source' | 'invalid-entry';
    readonly installed?: QaapPluginInstalledStateDTO;
    readonly bundled?: boolean;
}

/** Components of a plugin this build can run. Only these two are ever copied to a harness staging directory. */
export interface QaapPluginComponentsDTO {
    readonly skills: string[];
    readonly commands: string[];
}

export interface QaapPluginComponentDetails {
    readonly name: string;
    readonly description?: string;
}

export interface QaapPluginComposerSelection {
    readonly id: string;
    readonly name: string;
    readonly iconUrl?: string;
}

export interface QaapPluginAppDTO {
    readonly id: string;
    readonly title: string;
}

/** Display metadata only. Configuration, commands and credentials are never sent here. */
export interface QaapPluginDetailsDTO {
    readonly manifest: {
        readonly name: string;
        readonly description?: string;
        readonly version?: string;
        readonly author?: string;
        readonly homepage?: string;
    };
    readonly skills: QaapPluginComponentDetails[];
    readonly commands: QaapPluginComponentDetails[];
    readonly mcpServers: string[];
    readonly agents: number;
    readonly hooks: boolean;
    readonly unsupportedComponents: string[];
    readonly license?: string;
    readonly sha: string;
    readonly source?: { readonly repo: string; readonly path: string };
    readonly installed?: QaapPluginInstalledStateDTO;
}

/** An installed plugin of the owner. */
export interface QaapInstalledPluginDTO {
    readonly id: string;
    readonly name: string;
    readonly marketplace: string;
    readonly version: string;
    readonly sha: string;
    readonly enabled: boolean;
    readonly installedAt: number;
    readonly license?: string;
    readonly description?: string;
    readonly iconUrl?: string;
    /** Standalone applications available to open in the Work Hub. */
    readonly apps?: readonly QaapPluginAppDTO[];
    readonly bundled?: boolean;
    readonly components: QaapPluginComponentsDTO;
    /** Components present in the plugin that this build does not support yet (shown as "not yet supported"). */
    readonly unsupportedComponents: string[];
}

/** Body of `POST /marketplaces`. */
export interface QaapPluginMarketplaceAddRequest {
    /**
     * `owner/repo`, `https://github.com/owner/repo` (optionally `#ref` or `@ref`), or, on a local backend only, an
     * absolute path to a directory holding `.claude-plugin/marketplace.json` (or to that file).
     */
    readonly source: string;
    readonly ref?: string;
}

/** Body of `PUT /marketplaces/:name` and `PUT /installed/:id`. */
export interface QaapPluginEnabledRequest {
    readonly enabled: boolean;
}

/** Body of `POST /install`. */
export interface QaapPluginInstallRequest {
    readonly id: string;
}

/** Query of `GET /catalog`. */
export interface QaapPluginCatalogQuery {
    readonly tab?: QaapPluginCatalogTab;
    readonly q?: string;
}

/** Error with a stable code; the endpoint maps it to an HTTP status and an error body. */
export class QaapPluginError extends Error {
    constructor(readonly code: QaapPluginErrorCode, message: string) {
        super(message);
        this.name = 'QaapPluginError';
    }
}

/** Result of parsing an untrusted manifest: `value` is set only when nothing was rejected. */
export interface QaapPluginParseResult<T> {
    readonly value?: T;
    readonly errors: string[];
}

/** Catalog and installed plugins are cached this long before the catalog is fetched again. */
export const QAAP_PLUGIN_CATALOG_MAX_AGE_MS = 6 * 60 * 60 * 1000;
