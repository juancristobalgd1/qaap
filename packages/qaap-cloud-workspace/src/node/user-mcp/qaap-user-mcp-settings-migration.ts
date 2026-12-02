// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { QAAP_TENANT_BACKEND_MODE_ENV, QAAP_TENANT_LOGIN_ENV } from '@theia/qaap-adapters/lib/common/qaap-tenant-backend-auth';
import { resolveUserSettingsFilePath } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { isQaapReservedGithubMcpEntry } from '@theia/qaap-shared-core/lib/common/qaap-github-mcp-managed';
import type {
    QaapUserMcpMigrationResult,
    QaapUserMcpOAuthConfig,
    QaapUserMcpServerInput,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { isQaapHostedOrTenantBackendRuntime } from '../qaap-docker-control-plane';
import { QaapUserMcpRegistry, QaapUserMcpRegistryError } from './qaap-user-mcp-registry';

/** The preference that upstream's per-connection MCP manager reads; keep in sync with `@theia/ai-mcp` `MCP_SERVERS_PREF`. */
export const QAAP_USER_MCP_LEGACY_SETTING = 'ai-features.mcp.mcpServers';

const MAX_NAME_LENGTH = 100;

export interface QaapUserMcpSettingsMigrationOptions {
    readonly registry: QaapUserMcpRegistry;
    readonly homeDir?: string;
    readonly env?: NodeJS.ProcessEnv;
    /**
     * Hosted and per-tenant backends (default: as the gateway decides). Only there are local (stdio) entries moved:
     * the gateway never runs them, so keeping their environment variables in a plain settings file would only keep
     * the secrets exposed. Anywhere else a local server keeps working through upstream's manager and stays put.
     */
    readonly strict?: boolean;
    /** Entry names that other features manage in the preference (the marketplace plugins): never moved. */
    readonly keepNames?: ReadonlySet<string>;
}

type EntryOutcome = 'imported' | 'already-imported' | 'kept' | 'failed';

/**
 * One-time, idempotent move of the old `ai-features.mcp.mcpServers` preference into the user MCP registry.
 *
 * Until now a user's MCP servers lived in `settings.json`, headers and environment values in plain text. The
 * registry seals them and the gateway runs the sessions, so each importable entry is created in the registry
 * (sealed) and then REMOVED from the settings file, comments and layout of the rest of the file untouched.
 *
 * - Both files that can hold the preference are handled: the owner's sealed per-user file
 *   (`~/.qaap/users/<login>/settings.json`) and, only when the file is demonstrably the owner's own (a per-tenant
 *   backend of that login, or a local single-user backend), `~/.theia/settings.json`.
 * - An entry leaves a file only after it is in the registry (or was, with the same name and address), so a crash
 *   between the two steps loses nothing, and running again finishes the job without duplicating anything.
 * - Entries that are not ours to move stay: the managed GitHub entry, marketplace plugins, local servers outside a
 *   hosted backend, and entries the registry refuses (reported as `failed`).
 * - Nothing about the entries is ever logged or returned except counts.
 */
export class QaapUserMcpSettingsMigration {

    protected readonly registry: QaapUserMcpRegistry;
    protected readonly homeDir: string;
    protected readonly env: NodeJS.ProcessEnv;
    protected readonly strict: boolean;
    protected readonly keepNames: ReadonlySet<string>;

    constructor(options: QaapUserMcpSettingsMigrationOptions) {
        this.registry = options.registry;
        this.homeDir = options.homeDir ?? os.homedir();
        this.env = options.env ?? process.env;
        this.strict = options.strict ?? isQaapHostedOrTenantBackendRuntime(this.env);
        this.keepNames = options.keepNames ?? new Set();
    }

    run(ownerLogin: string): QaapUserMcpMigrationResult {
        const owner = QaapUserMcpRegistry.normalizeOwner(ownerLogin);
        const totals = { imported: 0, alreadyImported: 0, failed: 0 };
        // Kept entries are counted once even when both files list them.
        const keptNames = new Set<string>();
        const movedNames = new Set<string>();
        for (const file of this.settingsFiles(owner, ownerLogin)) {
            const outcome = this.migrateFile(owner, file);
            totals.imported += outcome.imported;
            totals.alreadyImported += outcome.alreadyImported;
            totals.failed += outcome.failed;
            outcome.keptNames.forEach(name => keptNames.add(name));
            outcome.movedNames.forEach(name => movedNames.add(name));
        }
        return { ...totals, kept: keptNames.size, movedNames: [...movedNames].sort() };
    }

    /** The files that may hold the owner's preference, most specific first. */
    protected settingsFiles(owner: string, ownerLogin: string): string[] {
        // The per-user file is written under the login as the session spelled it; the registry key is its lower-case
        // form. On a case-sensitive file system `Alice` and `alice` are two directories, so both are looked at.
        const files = [...new Set([ownerLogin.trim(), owner].map(login => resolveUserSettingsFilePath(login, this.homeDir)))];
        if (this.ownsSharedSettings(owner)) {
            files.push(path.join(this.homeDir, '.theia', 'settings.json'));
        }
        // A symbolic link is never followed: it could point a root-owned rewrite at any file of the container.
        return files.filter(file => {
            try {
                return fs.lstatSync(file).isFile();
            } catch {
                return false;
            }
        });
    }

    /** `~/.theia/settings.json` is the owner's own only in a per-tenant backend of that login or outside a hosted backend. */
    protected ownsSharedSettings(owner: string): boolean {
        if (!this.strict) {
            return true;
        }
        const tenantLogin = this.env[QAAP_TENANT_LOGIN_ENV]?.trim().toLowerCase();
        return /^(1|true)$/i.test(this.env[QAAP_TENANT_BACKEND_MODE_ENV]?.trim() ?? '') && !!tenantLogin && tenantLogin === owner;
    }

    protected migrateFile(owner: string, file: string): { imported: number; alreadyImported: number; failed: number; keptNames: string[]; movedNames: string[] } {
        const result = { imported: 0, alreadyImported: 0, failed: 0, keptNames: [] as string[], movedNames: [] as string[] };
        let text: string;
        try {
            text = fs.readFileSync(file, 'utf8');
        } catch {
            return result;
        }
        const errors: ParseError[] = [];
        const settings: unknown = parse(text, errors, { allowTrailingComma: true });
        if (errors.length > 0 || !settings || typeof settings !== 'object' || Array.isArray(settings)) {
            // A file that does not parse is never rewritten.
            return result;
        }
        const servers = (settings as Record<string, unknown>)[QAAP_USER_MCP_LEGACY_SETTING];
        if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
            return result;
        }
        const removable: string[] = [];
        for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
            const outcome = this.migrateEntry(owner, name, entry);
            if (outcome === 'imported') {
                result.imported++;
                removable.push(name);
            } else if (outcome === 'already-imported') {
                result.alreadyImported++;
                removable.push(name);
            } else if (outcome === 'failed') {
                result.failed++;
            } else {
                result.keptNames.push(name);
            }
        }
        if (removable.length > 0) {
            this.removeEntries(file, text, removable);
            result.movedNames.push(...removable);
        }
        return result;
    }

    protected migrateEntry(owner: string, name: string, entry: unknown): EntryOutcome {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)
            || isQaapReservedGithubMcpEntry(name, entry) || this.keepNames.has(name)) {
            return 'kept';
        }
        const candidate = entry as Record<string, unknown>;
        let input: QaapUserMcpServerInput | undefined;
        if (typeof candidate.serverUrl === 'string' && !('command' in candidate)) {
            input = this.remoteInput(name, candidate);
        } else if (typeof candidate.command === 'string' && !('serverUrl' in candidate)) {
            if (!this.strict) {
                return 'kept';
            }
            input = this.localInput(name, candidate);
        }
        if (!input) {
            return 'failed';
        }
        const same = this.registry.list(owner).filter(server =>
            server.transport === (input!.transport ?? 'http') && server.target === input!.target.trim() && server.name === input!.name.trim());
        if (same.length > 0) {
            // Only an entry that carries the same credentials counts as the earlier import of this one: anything
            // else would drop a secret that exists nowhere but in the settings file.
            const carriesSame = same.some(server => !server.secretsUnreadable
                && QaapUserMcpSettingsMigration.sameStrings(server.headers, input!.headers)
                && QaapUserMcpSettingsMigration.sameStrings(server.env, input!.env)
                && JSON.stringify(server.oauth ?? null) === JSON.stringify(input!.oauth ?? null));
            return carriesSame ? 'already-imported' : 'kept';
        }
        try {
            this.registry.create(owner, { ...input, alias: this.registry.suggestAlias(owner, name) });
            return 'imported';
        } catch (error) {
            if (!(error instanceof QaapUserMcpRegistryError)) {
                throw error;
            }
            return 'failed';
        }
    }

    protected remoteInput(name: string, entry: Record<string, unknown>): QaapUserMcpServerInput | undefined {
        const headers: Record<string, string> = {};
        if (entry.headers !== undefined) {
            if (!QaapUserMcpSettingsMigration.isStringRecord(entry.headers)) {
                return undefined;
            }
            Object.assign(headers, entry.headers);
        }
        if (typeof entry.serverAuthToken === 'string' && entry.serverAuthToken) {
            const header = typeof entry.serverAuthTokenHeader === 'string' && entry.serverAuthTokenHeader.trim()
                ? entry.serverAuthTokenHeader.trim()
                : undefined;
            // Same wire format as upstream's remote transport: a named header carries the token as is, the default is a bearer token.
            headers[header ?? 'Authorization'] = header ? entry.serverAuthToken : `Bearer ${entry.serverAuthToken}`;
        }
        const oauth = entry.oauth === undefined || entry.oauth === false ? undefined : this.oauthConfig(entry.oauth);
        if (entry.oauth !== undefined && entry.oauth !== false && !oauth) {
            return undefined;
        }
        return {
            alias: '',
            name: name.slice(0, MAX_NAME_LENGTH).trim(),
            transport: 'http',
            target: entry.serverUrl as string,
            headers,
            ...(oauth && { oauth }),
            policy: 'ask',
            attachMode: 'conversation',
        };
    }

    protected localInput(name: string, entry: Record<string, unknown>): QaapUserMcpServerInput | undefined {
        const args = entry.args === undefined ? [] : entry.args;
        if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
            return undefined;
        }
        if (entry.env !== undefined && !QaapUserMcpSettingsMigration.isStringRecord(entry.env)) {
            return undefined;
        }
        return {
            alias: '',
            name: name.slice(0, MAX_NAME_LENGTH).trim(),
            transport: 'stdio',
            // A display form only: the gateway does not run local servers yet (they need the launcher of a later change).
            target: [entry.command as string, ...(args as string[])].join(' '),
            env: (entry.env as Record<string, string> | undefined) ?? {},
            policy: 'ask',
            attachMode: 'conversation',
        };
    }

    protected oauthConfig(value: unknown): QaapUserMcpOAuthConfig | undefined {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            return undefined;
        }
        const oauth = value as Record<string, unknown>;
        const text = (field: string): string | undefined => typeof oauth[field] === 'string' && oauth[field] ? oauth[field] as string : undefined;
        const scopes = Array.isArray(oauth.scopes) && oauth.scopes.every(scope => typeof scope === 'string') ? oauth.scopes as string[] : undefined;
        return {
            clientId: text('clientId'),
            clientSecret: text('clientSecret'),
            scopes,
            authorizationServer: text('authorizationServer'),
            resource: text('resource'),
        };
    }

    /** Deletes the moved entries from the settings text (and the whole property once empty), keeping comments and layout. */
    protected removeEntries(file: string, text: string, names: readonly string[]): void {
        const formattingOptions = { insertSpaces: true, tabSize: 4 };
        let edited = text;
        for (const name of names) {
            edited = applyEdits(edited, modify(edited, [QAAP_USER_MCP_LEGACY_SETTING, name], undefined, { formattingOptions }));
        }
        const remaining = (parse(edited, [], { allowTrailingComma: true }) as Record<string, unknown> | undefined)?.[QAAP_USER_MCP_LEGACY_SETTING];
        if (remaining && typeof remaining === 'object' && Object.keys(remaining).length === 0) {
            edited = applyEdits(edited, modify(edited, [QAAP_USER_MCP_LEGACY_SETTING], undefined, { formattingOptions }));
        }
        // A random temporary name created exclusively and without following links: a planted `<file>.<pid>.tmp`
        // symlink (the pid is guessable) must not redirect this write to another file. The mode is set at creation.
        const tmpPath = `${file}.${randomBytes(8).toString('hex')}.tmp`;
        const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
        const descriptor = fs.openSync(tmpPath, flags, 0o600);
        try {
            fs.writeSync(descriptor, edited);
            fs.fsyncSync(descriptor);
        } finally {
            fs.closeSync(descriptor);
        }
        try {
            fs.renameSync(tmpPath, file);
        } catch (error) {
            fs.rmSync(tmpPath, { force: true });
            throw error;
        }
    }

    protected static sameStrings(stored: Readonly<Record<string, string>>, incoming: Readonly<Record<string, string>> | undefined): boolean {
        const left = Object.entries(stored).sort(([a], [b]) => a.localeCompare(b));
        const right = Object.entries(incoming ?? {}).sort(([a], [b]) => a.localeCompare(b));
        return JSON.stringify(left) === JSON.stringify(right);
    }

    protected static isStringRecord(value: unknown): value is Record<string, string> {
        return !!value && typeof value === 'object' && !Array.isArray(value)
            && Object.values(value as Record<string, unknown>).every(item => typeof item === 'string');
    }
}
