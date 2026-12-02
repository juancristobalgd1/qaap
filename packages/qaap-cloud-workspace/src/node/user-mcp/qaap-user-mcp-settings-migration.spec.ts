// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseQaapSecretKeys, QaapSecretCipher } from '@theia/qaap-persistence/lib/node/qaap-secret-cipher';
import { QaapSqliteConnectionRegistry } from '@theia/qaap-persistence/lib/node/qaap-sqlite-store';
import { resolveUserSettingsFilePath } from '@theia/qaap-adapters/lib/common/qaap-user-isolation';
import { QaapUserMcpRegistry } from './qaap-user-mcp-registry';
import { QAAP_USER_MCP_LEGACY_SETTING, QaapUserMcpSettingsMigration } from './qaap-user-mcp-settings-migration';

const KEY = Buffer.alloc(32, 7).toString('base64');
const SECRET = 'sk-plain-text-header-secret';
const ENV_SECRET = 'sk-plain-text-env-secret';

describe('QaapUserMcpSettingsMigration', () => {
    let home: string;
    let databasePath: string;
    let connections: QaapSqliteConnectionRegistry;
    let registry: QaapUserMcpRegistry;

    const userFile = (): string => resolveUserSettingsFilePath('alice', home);
    const sharedFile = (): string => path.join(home, '.theia', 'settings.json');
    const write = (file: string, text: string): void => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    };
    const migration = (options: { strict?: boolean; env?: NodeJS.ProcessEnv } = {}): QaapUserMcpSettingsMigration => new QaapUserMcpSettingsMigration({
        registry,
        homeDir: home,
        strict: options.strict ?? true,
        env: options.env ?? { QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'alice' },
        keepNames: new Set(['slack']),
    });

    const legacy = `{
    // my servers
    "ai-features.mcp.mcpServers": {
        "wajo": {
            "serverUrl": "https://mcp.api.wajo.ai/fo",
            "serverAuthToken": "${SECRET}",
            "headers": { "X-Team": "qaap" },
            "autostart": true
        },
        "oauthy": { "serverUrl": "https://mcp.example.com/mcp", "oauth": { "clientId": "public" } },
        "localdb": { "command": "npx", "args": ["-y", "db-mcp"], "env": { "DB_PASSWORD": "${ENV_SECRET}" } },
        "slack": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-slack"] },
        "qaap-github": { "serverUrl": "https://api.githubcopilot.com/mcp/readonly" }
    },
    "ai-features.other": "keep me"
}
`;

    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'qaap-user-mcp-migration-'));
        databasePath = path.join(home, 'user-mcp.sqlite');
        connections = QaapSqliteConnectionRegistry.shared;
        registry = new QaapUserMcpRegistry({
            databasePath,
            cipher: new QaapSecretCipher(parseQaapSecretKeys(`k1:${KEY}`)),
            connections,
        });
    });

    afterEach(() => {
        connections.closeUnder(home);
        fs.rmSync(home, { recursive: true, force: true });
    });

    it('moves importable entries into the registry and leaves no plain text in the settings or the database', () => {
        write(userFile(), legacy);
        const result = migration().run('alice');

        expect(result).to.deep.include({ imported: 3, alreadyImported: 0, kept: 2, failed: 0 });
        expect([...result.movedNames]).to.deep.equal(['localdb', 'oauthy', 'wajo']);

        const servers = registry.list('alice');
        expect(servers.map(server => server.name).sort()).to.deep.equal(['localdb', 'oauthy', 'wajo']);
        const wajo = servers.find(server => server.name === 'wajo')!;
        expect(wajo.headers).to.deep.equal({ 'X-Team': 'qaap', Authorization: `Bearer ${SECRET}` });
        expect(wajo.policy).to.equal('ask');
        expect(servers.find(server => server.name === 'oauthy')!.oauth).to.include({ clientId: 'public' });
        expect(servers.find(server => server.name === 'localdb')!.env).to.deep.equal({ DB_PASSWORD: ENV_SECRET });

        const settings = fs.readFileSync(userFile(), 'utf8');
        expect(settings).to.not.include(SECRET);
        expect(settings).to.not.include(ENV_SECRET);
        expect(settings).to.include('// my servers');
        expect(settings).to.include('"ai-features.other": "keep me"');
        // The entries that are not ours to move stay where they are.
        expect(settings).to.include('"slack"');
        expect(settings).to.include('"qaap-github"');
        expect(settings).to.not.include('"wajo"');

        const database = fs.readFileSync(databasePath);
        expect(database.includes(SECRET)).to.equal(false);
        expect(database.includes(ENV_SECRET)).to.equal(false);
    });

    it('is idempotent: a second run changes nothing and creates no duplicates', () => {
        write(userFile(), legacy);
        migration().run('alice');
        const afterFirst = fs.readFileSync(userFile(), 'utf8');
        const idsAfterFirst = registry.list('alice').map(server => server.id).sort();

        const second = migration().run('alice');

        expect(second).to.deep.include({ imported: 0, alreadyImported: 0, failed: 0, kept: 2 });
        expect([...second.movedNames]).to.deep.equal([]);
        expect(fs.readFileSync(userFile(), 'utf8')).to.equal(afterFirst);
        expect(registry.list('alice').map(server => server.id).sort()).to.deep.equal(idsAfterFirst);
    });

    it('finishes the job after a crash between the import and the settings rewrite, without a duplicate', () => {
        write(userFile(), legacy);
        migration().run('alice');
        // The crash left the settings as they were: the same entries are still there, already in the registry.
        write(userFile(), legacy);

        const rerun = migration().run('alice');

        expect(rerun).to.deep.include({ imported: 0, alreadyImported: 3, failed: 0 });
        expect(registry.list('alice')).to.have.length(3);
        expect(fs.readFileSync(userFile(), 'utf8')).to.not.include(SECRET);
    });

    it('does not drop credentials that differ from the registry entry with the same name and address', () => {
        write(userFile(), legacy);
        migration().run('alice');
        write(userFile(), `{ "${QAAP_USER_MCP_LEGACY_SETTING}": { "wajo": { "serverUrl": "https://mcp.api.wajo.ai/fo", "serverAuthToken": "a-different-token" } } }`);

        const rerun = migration().run('alice');

        // The new token exists nowhere else: the entry stays in the settings for the person to deal with.
        expect(rerun.imported + rerun.alreadyImported).to.equal(0);
        expect(rerun.kept).to.equal(1);
        expect(fs.readFileSync(userFile(), 'utf8')).to.include('a-different-token');
    });

    it('moves the tenant\'s own ~/.theia/settings.json too, and only there', () => {
        write(sharedFile(), `{ "${QAAP_USER_MCP_LEGACY_SETTING}": { "shared": { "serverUrl": "https://mcp.example.org/x", "headers": { "X-Key": "${SECRET}" } } } }`);

        migration().run('alice');
        expect(registry.list('alice').map(server => server.name)).to.deep.equal(['shared']);
        expect(fs.readFileSync(sharedFile(), 'utf8')).to.not.include(SECRET);
        // The property is gone once its last entry left.
        expect(fs.readFileSync(sharedFile(), 'utf8')).to.not.include(QAAP_USER_MCP_LEGACY_SETTING);
    });

    it('never reads ~/.theia/settings.json for a login that is not the backend\'s tenant', () => {
        write(sharedFile(), `{ "${QAAP_USER_MCP_LEGACY_SETTING}": { "shared": { "serverUrl": "https://mcp.example.org/x", "headers": { "X-Key": "${SECRET}" } } } }`);

        migration({ env: { QAAP_TENANT_BACKEND_MODE: '1', QAAP_TENANT_LOGIN: 'bob' } }).run('alice');

        expect(registry.list('alice')).to.deep.equal([]);
        expect(fs.readFileSync(sharedFile(), 'utf8')).to.include(SECRET);
    });

    it('keeps local servers where they are outside a hosted backend', () => {
        write(userFile(), legacy);

        const result = migration({ strict: false }).run('alice');

        expect(registry.list('alice').map(server => server.name).sort()).to.deep.equal(['oauthy', 'wajo']);
        expect(result.kept).to.equal(3);
        expect(fs.readFileSync(userFile(), 'utf8')).to.include('"localdb"');
    });

    it('leaves entries the registry refuses in the settings and counts them as failed', () => {
        write(userFile(), `{ "${QAAP_USER_MCP_LEGACY_SETTING}": { "bad": { "serverUrl": "ftp://nope.example.com" }, "ok": { "serverUrl": "https://ok.example.com/mcp" } } }`);

        const result = migration().run('alice');

        expect(result).to.deep.include({ imported: 1, failed: 1 });
        expect(fs.readFileSync(userFile(), 'utf8')).to.include('"bad"');
        expect(fs.readFileSync(userFile(), 'utf8')).to.not.include('"ok"');
    });

    it('never rewrites a settings file that does not parse', () => {
        const broken = `{ "${QAAP_USER_MCP_LEGACY_SETTING}": { "wajo": { "serverUrl": "https://x.example.com", "serverAuthToken": "${SECRET}" } `;
        write(userFile(), broken);

        const result = migration().run('alice');

        expect(result).to.deep.include({ imported: 0, failed: 0 });
        expect(fs.readFileSync(userFile(), 'utf8')).to.equal(broken);
    });

    it('never follows a symbolic link: neither reads nor rewrites a settings file that is one', () => {
        const target = path.join(home, 'elsewhere.json');
        fs.writeFileSync(target, `{ "${QAAP_USER_MCP_LEGACY_SETTING}": { "wajo": { "serverUrl": "https://mcp.api.wajo.ai/fo", "serverAuthToken": "${SECRET}" } } }`);
        fs.mkdirSync(path.dirname(userFile()), { recursive: true });
        fs.symlinkSync(target, userFile());

        const result = migration().run('alice');

        expect(result).to.deep.include({ imported: 0, alreadyImported: 0, failed: 0 });
        expect(registry.list('alice')).to.deep.equal([]);
        expect(fs.readFileSync(target, 'utf8')).to.include(SECRET);
        expect(fs.lstatSync(userFile()).isSymbolicLink()).to.equal(true);
    });

    it('does not write through a planted temporary file name', () => {
        write(userFile(), legacy);
        const victim = path.join(home, 'victim.txt');
        fs.writeFileSync(victim, 'untouched');
        // The old scheme wrote to `<file>.<pid>.tmp`: plant a link at that predictable name.
        fs.symlinkSync(victim, `${userFile()}.${process.pid}.tmp`);

        migration().run('alice');

        expect(fs.readFileSync(victim, 'utf8')).to.equal('untouched');
        expect(fs.readFileSync(userFile(), 'utf8')).to.not.include(SECRET);
        expect(fs.readdirSync(path.dirname(userFile())).filter(name => name.endsWith('.tmp') && !name.includes(String(process.pid)))).to.deep.equal([]);
    });

    it('leaves the settings file owner-only (0600)', () => {
        write(userFile(), legacy);
        migration().run('alice');
        expect(fs.readFileSync(userFile(), 'utf8')).to.not.include(SECRET);
        // Windows has no POSIX permission bits (stat reports 0666 there), so the mode is only checked elsewhere.
        if (process.platform !== 'win32') {
            expect(fs.statSync(userFile()).mode & 0o777).to.equal(0o600);
        }
    });

    it('finds the per-user file under the login as the session spelled it, not only in lower case', () => {
        const mixed = resolveUserSettingsFilePath('Alice', home);
        fs.mkdirSync(path.dirname(mixed), { recursive: true });
        fs.writeFileSync(mixed, `{ "${QAAP_USER_MCP_LEGACY_SETTING}": { "wajo": { "serverUrl": "https://mcp.api.wajo.ai/fo", "serverAuthToken": "${SECRET}" } } }`);

        const result = migration().run('Alice');

        expect(result.imported).to.equal(1);
        expect(fs.readFileSync(mixed, 'utf8')).to.not.include(SECRET);
        expect(registry.list('alice').map(server => server.name)).to.deep.equal(['wajo']);
    });

    it('trims a name after cutting it, so a retry matches the stored entry and creates no duplicate', () => {
        const long = `${'n'.repeat(99)} tail`;
        write(userFile(), `{ "${QAAP_USER_MCP_LEGACY_SETTING}": { "${long}": { "serverUrl": "https://mcp.example.com/x" } } }`);
        migration().run('alice');
        write(userFile(), `{ "${QAAP_USER_MCP_LEGACY_SETTING}": { "${long}": { "serverUrl": "https://mcp.example.com/x" } } }`);

        const rerun = migration().run('alice');

        expect(rerun.alreadyImported).to.equal(1);
        expect(registry.list('alice')).to.have.length(1);
    });

    it('does not return anything about an entry beyond counts and the names the person chose', () => {
        write(userFile(), legacy);
        const serialized = JSON.stringify(migration().run('alice'));
        expect(serialized).to.not.include(SECRET);
        expect(serialized).to.not.include(ENV_SECRET);
        expect(serialized).to.not.include('mcp.api.wajo.ai');
    });
});
