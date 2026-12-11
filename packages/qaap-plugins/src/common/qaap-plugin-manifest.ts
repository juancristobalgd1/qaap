// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { QaapPluginParseResult } from './qaap-plugin-types';

/** Plugin and marketplace names: the same rule Claude Code applies. */
const NAME_PATTERN = /^[a-z0-9][a-z0-9-_.]{0,63}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const REF_PATTERN = /^[A-Za-z0-9._/-]{1,200}$/;
const MAX_PATH_LENGTH = 512;
const MAX_TEXT_LENGTH = 1000;

/** Where a plugin manifest may sit inside a plugin root, in this order. */
export const QAAP_PLUGIN_MANIFEST_CANDIDATES: ReadonlyArray<string> = [
    '.zcode-plugin/plugin.json',
    '.claude-plugin/plugin.json',
    '.codex-plugin/plugin.json',
    'plugin.json',
];

/** Where a marketplace catalog lives inside its repository. */
export const QAAP_MARKETPLACE_MANIFEST_PATH = '.claude-plugin/marketplace.json';

/** Manifest keys this build does not run yet; a plugin declaring one is installed with the component listed as unsupported. */
const UNSUPPORTED_MANIFEST_KEYS: ReadonlyArray<string> = ['agents', 'hooks', 'mcpServers', 'lspServers', 'bin', 'settings', 'outputStyles'];

/** Manifest keys a marketplace entry may carry for `strict: false` (the entry itself is the manifest). */
const ENTRY_MANIFEST_KEYS: ReadonlyArray<string> = ['skills', 'commands', ...UNSUPPORTED_MANIFEST_KEYS, 'ui'];

export function isValidQaapPluginName(name: unknown): name is string {
    return typeof name === 'string' && NAME_PATTERN.test(name);
}

/** Most distinct plugin ids one request may carry; extra valid ids are dropped. */
export const QAAP_MAX_PLUGIN_IDS_PER_REQUEST = 8;

/**
 * Plugin ids from a request body: trimmed, deduplicated, and kept only when shaped `name@marketplace`
 * with valid names. Junk entries are dropped. Returns `undefined` when none remain, so callers omit the field.
 */
export function readQaapPluginIds(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) {
        return undefined;
    }
    const ids = new Set<string>();
    for (const entry of value.slice(0, 32)) {
        if (ids.size >= QAAP_MAX_PLUGIN_IDS_PER_REQUEST) {
            break;
        }
        if (typeof entry !== 'string') {
            continue;
        }
        const id = entry.trim();
        if (!id || id.length > 129) {
            continue;
        }
        const parts = id.split('@');
        if (parts.length === 2 && parts.every(isValidQaapPluginName)) {
            ids.add(id);
        }
    }
    return ids.size ? [...ids] : undefined;
}

/**
 * A path from an untrusted manifest, normalized to POSIX form without `./` prefixes and trailing slashes.
 * `''` is the plugin root. Refused: non-strings, backslashes, NUL, absolute paths, drive letters, `~`,
 * `..` segments, values that start with a dot but not with `./`, and overlong values.
 */
export function normalizeQaapPluginRelativePath(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > MAX_PATH_LENGTH) {
        return undefined;
    }
    if (/[\\\0]/.test(value) || value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.startsWith('~')) {
        return undefined;
    }
    if (value.startsWith('.') && value !== '.' && !value.startsWith('./')) {
        return undefined;
    }
    const segments = value.split('/').filter(segment => segment !== '' && segment !== '.');
    if (segments.some(segment => segment === '..')) {
        return undefined;
    }
    return segments.join('/');
}

/** Joins two normalized relative paths; `undefined` if the result would leave the root. */
export function joinQaapPluginRelativePath(base: string, child: string): string | undefined {
    return normalizeQaapPluginRelativePath([base, child].filter(part => part !== '').join('/'));
}

export interface QaapParsedPluginManifest {
    readonly name: string;
    readonly version?: string;
    readonly description?: string;
    readonly author?: string;
    readonly license?: string;
    readonly homepage?: string;
    readonly category?: string;
    readonly keywords: string[];
    /** Directories (relative to the plugin root) that hold skills; default `skills`. */
    readonly skillPaths: string[];
    /** Directories (relative to the plugin root) that hold commands; default `commands`. */
    readonly commandPaths: string[];
    /** Manifest keys (and `ui.surfaces`) naming components this build does not support. */
    readonly unsupportedComponents: string[];
}

export interface QaapParsedMarketplace {
    readonly name: string;
    readonly owner?: string;
    readonly description?: string;
    /** Normalized directory that holds the plugins of relative sources; `''` for the repository root. */
    readonly pluginRoot: string;
    readonly plugins: QaapParsedMarketplacePlugin[];
    /** Entries that were refused, each with its reason; they are not in `plugins`. */
    readonly rejected: string[];
}

export interface QaapParsedMarketplacePlugin {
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
    /** Component fields of the entry, kept for `strict: false` entries that act as the manifest. */
    readonly manifest: Record<string, unknown>;
}

/**
 * Where a plugin comes from, as declared by a marketplace.
 * - `relative`: a directory of the marketplace repository itself (`path` is already joined with `pluginRoot`).
 * - `github`: a directory of another GitHub repository (`path` `''` is its root); `ref`/`sha` are optional pins.
 * - `unsupported`: any other source type (npm, archive, command, non-GitHub git); never installed in this build.
 */
export type QaapPluginSource =
    | { readonly kind: 'relative'; readonly path: string }
    | { readonly kind: 'github'; readonly repo: string; readonly ref?: string; readonly sha?: string; readonly path: string }
    /**
     * A directory on the local backend's disk. `root` is the marketplace directory (holding `.claude-plugin/`) and
     * `path` the absolute plugin directory, which must stay inside `root`. Never produced on a hosted backend.
     */
    | { readonly kind: 'local'; readonly root: string; readonly path: string }
    | { readonly kind: 'unsupported'; readonly type: string };

export interface QaapGithubRepositoryReference {
    /** `owner/repo`, without `.git`. */
    readonly repo: string;
}

/** Accepts `owner/repo` or an `https://github.com/owner/repo` URL (optional `.git` and trailing slash). Anything else is `undefined`. */
export function parseGithubRepositoryReference(value: string): QaapGithubRepositoryReference | undefined {
    const trimmed = value.trim();
    const short = /^([^/\s]+)\/([^/\s]+)$/.exec(trimmed);
    if (short) {
        return toRepositoryReference(short[1], short[2]);
    }
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return undefined;
    }
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password || url.port
        || url.search || url.hash) {
        return undefined;
    }
    const segments = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
    return segments.length === 2 ? toRepositoryReference(segments[0], segments[1]) : undefined;
}

function toRepositoryReference(owner: string, rawRepo: string): QaapGithubRepositoryReference | undefined {
    const repo = rawRepo.replace(/\.git$/, '');
    if (!GITHUB_OWNER_PATTERN.test(owner) || !GITHUB_REPO_PATTERN.test(repo) || repo === '.' || repo === '..') {
        return undefined;
    }
    return { repo: `${owner}/${repo}` };
}

/** A git ref (branch, tag or short sha) from user or manifest input; `undefined` if it is not a plain ref. */
export function normalizeQaapPluginRef(value: unknown): string | undefined {
    if (typeof value !== 'string' || !REF_PATTERN.test(value) || value.includes('..') || value.startsWith('-') || value.endsWith('/')) {
        return undefined;
    }
    return value;
}

/** Parses the component fields of a plugin manifest. Unknown keys are ignored; unsafe paths are errors. */
export function parseQaapPluginManifest(json: unknown): QaapPluginParseResult<QaapParsedPluginManifest> {
    const errors: string[] = [];
    const record = asRecord(json);
    if (!record) {
        return { errors: ['The plugin manifest must be a JSON object.'] };
    }
    if (!isValidQaapPluginName(record.name)) {
        errors.push('The plugin name must match ^[a-z0-9][a-z0-9-_.]{0,63}$.');
    }
    const skillPaths = readPathList(record.skills, ['skills'], 'skills', errors);
    const commandPaths = readPathList(record.commands, ['commands'], 'commands', errors);
    const unsupportedComponents = UNSUPPORTED_MANIFEST_KEYS.filter(key => record[key] !== undefined);
    if (record.ui !== undefined) {
        unsupportedComponents.push('ui.surfaces');
    }
    if (errors.length > 0 || !isValidQaapPluginName(record.name)) {
        return { errors };
    }
    return {
        value: {
            name: record.name as string,
            version: readText(record.version, 64),
            description: readText(record.description, MAX_TEXT_LENGTH),
            author: readAuthor(record.author),
            license: readText(record.license, 128),
            homepage: readText(record.homepage, 2048),
            category: readText(record.category, 64),
            keywords: readKeywords(record.keywords),
            skillPaths,
            commandPaths,
            unsupportedComponents,
        },
        errors,
    };
}

/**
 * Parses a `marketplace.json`. Malformed plugin entries are dropped and listed in `rejected`; a document without
 * a valid name or without a `plugins` array is refused as a whole.
 */
export function parseQaapMarketplace(json: unknown): QaapPluginParseResult<QaapParsedMarketplace> {
    const record = asRecord(json);
    if (!record) {
        return { errors: ['The marketplace must be a JSON object.'] };
    }
    const errors: string[] = [];
    if (!isValidQaapPluginName(record.name)) {
        errors.push('The marketplace name must match ^[a-z0-9][a-z0-9-_.]{0,63}$.');
    }
    if (!Array.isArray(record.plugins)) {
        errors.push('The marketplace must list its plugins in a "plugins" array.');
    }
    if (errors.length > 0 || !isValidQaapPluginName(record.name) || !Array.isArray(record.plugins)) {
        return { errors };
    }
    const metadata = asRecord(record.metadata);
    const pluginRoot = normalizeQaapPluginRelativePath(metadata?.pluginRoot ?? '');
    if (pluginRoot === undefined) {
        return { errors: ['The marketplace pluginRoot is not a safe relative path.'] };
    }
    const plugins: QaapParsedMarketplacePlugin[] = [];
    const rejected: string[] = [];
    for (const raw of record.plugins) {
        const plugin = parseMarketplacePlugin(raw, pluginRoot);
        if (plugin.value) {
            plugins.push(plugin.value);
        } else {
            rejected.push(...plugin.errors);
        }
    }
    const owner = asRecord(record.owner);
    return {
        value: {
            name: record.name as string,
            owner: readText(owner?.name, 128),
            description: readText(metadata?.description, MAX_TEXT_LENGTH),
            pluginRoot,
            plugins,
            rejected,
        },
        errors: [],
    };
}

function parseMarketplacePlugin(raw: unknown, pluginRoot: string): QaapPluginParseResult<QaapParsedMarketplacePlugin> {
    const record = asRecord(raw);
    if (!record || !isValidQaapPluginName(record.name)) {
        return { errors: ['A marketplace entry has no valid plugin name.'] };
    }
    const name = record.name as string;
    const source = parseQaapPluginSource(record.source, pluginRoot);
    if (!source) {
        return { errors: [`Plugin "${name}" has an invalid source.`] };
    }
    const manifest: Record<string, unknown> = {};
    for (const key of ENTRY_MANIFEST_KEYS) {
        if (record[key] !== undefined) {
            manifest[key] = record[key];
        }
    }
    return {
        value: {
            name,
            description: readText(record.description, MAX_TEXT_LENGTH),
            version: readText(record.version, 64),
            author: readAuthor(record.author),
            category: readText(record.category, 64),
            keywords: readKeywords(record.keywords),
            license: readText(record.license, 128),
            homepage: readText(record.homepage, 2048),
            iconUrl: readHttpsUrl(record.icon ?? record.iconUrl),
            strict: record.strict !== false,
            source,
            manifest,
        },
        errors: [],
    };
}

/**
 * The source of a marketplace plugin entry. A string is a path inside the marketplace repository, resolved
 * against `pluginRoot`; an object names its source type. Returns `undefined` for a malformed source.
 */
export function parseQaapPluginSource(raw: unknown, pluginRoot: string): QaapPluginSource | undefined {
    if (typeof raw === 'string') {
        const own = normalizeQaapPluginRelativePath(raw);
        const joined = own === undefined ? undefined : joinQaapPluginRelativePath(pluginRoot, own);
        return joined === undefined ? undefined : { kind: 'relative', path: joined };
    }
    const record = asRecord(raw);
    if (!record || typeof record.source !== 'string') {
        return undefined;
    }
    const ref = record.ref === undefined ? undefined : normalizeQaapPluginRef(record.ref);
    const sha = record.sha === undefined ? undefined : (typeof record.sha === 'string' && SHA_PATTERN.test(record.sha) ? record.sha.toLowerCase() : undefined);
    if ((record.ref !== undefined && ref === undefined) || (record.sha !== undefined && sha === undefined)) {
        return undefined;
    }
    if (record.source === 'github') {
        const reference = typeof record.repo === 'string' ? parseGithubRepositoryReference(record.repo) : undefined;
        return reference ? githubSource(reference.repo, ref, sha, record.path) : undefined;
    }
    if (record.source === 'url' || record.source === 'git-subdir') {
        const isSubdir = record.source === 'git-subdir';
        const reference = typeof record.url === 'string' ? parseGithubRepositoryReference(record.url) : undefined;
        if (!reference) {
            return typeof record.url === 'string' ? { kind: 'unsupported', type: record.source } : undefined;
        }
        if (isSubdir && typeof record.path !== 'string') {
            return undefined;
        }
        return githubSource(reference.repo, ref, sha, isSubdir ? record.path : '');
    }
    return { kind: 'unsupported', type: record.source };
}

function githubSource(repo: string, ref: string | undefined, sha: string | undefined, rawPath: unknown): QaapPluginSource | undefined {
    const path = rawPath === undefined ? '' : normalizeQaapPluginRelativePath(rawPath);
    if (path === undefined) {
        return undefined;
    }
    return { kind: 'github', repo, ref, sha, path };
}

function readPathList(raw: unknown, fallback: string[], field: string, errors: string[]): string[] {
    if (raw === undefined) {
        return fallback;
    }
    const values = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : undefined;
    if (!values) {
        errors.push(`"${field}" must be a path or a list of paths.`);
        return fallback;
    }
    const paths: string[] = [];
    for (const value of values) {
        const normalized = normalizeQaapPluginRelativePath(value);
        if (normalized === undefined) {
            errors.push(`"${field}" contains an unsafe path.`);
        } else {
            paths.push(normalized);
        }
    }
    return paths;
}

function readText(value: unknown, maxLength: number): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

function readAuthor(value: unknown): string | undefined {
    if (typeof value === 'string') {
        return readText(value, 128);
    }
    return readText(asRecord(value)?.name, 128);
}

function readKeywords(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        .map(item => item.trim().slice(0, 64))
        .slice(0, 20);
}

function readHttpsUrl(value: unknown): string | undefined {
    const text = readText(value, 2048);
    if (!text) {
        return undefined;
    }
    try {
        return new URL(text).protocol === 'https:' ? text : undefined;
    } catch {
        return undefined;
    }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
