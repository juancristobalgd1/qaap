// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { OS } from '@theia/core';
import { injectable } from '@theia/core/shared/inversify';
import { RemoteCliContext, RemotePlatform } from '@theia/core/lib/node/remote/remote-cli-contribution';
import { RemoteConnection } from '@theia/remote/lib/electron-node/remote-types';
import { RemoteSetupService } from '@theia/remote/lib/electron-node/setup/remote-setup-service';

/**
 * Address the remote backend binds to. Theia binds `0.0.0.0` and no authentication protects the backend, so
 * anyone who can reach the server could drive its terminals and file system. The SSH tunnel
 * (`direct-tcpip` to `127.0.0.1`) is the only way in Qaap needs.
 */
export const QAAP_REMOTE_BACKEND_HOSTNAME = '127.0.0.1';

/** What the remote backend prints once it listens: `Theia app listening on http://127.0.0.1:<port>.` */
export const QAAP_REMOTE_LISTENING_REGEX = /listening on http:\/\/127\.0\.0\.1:(\d+)/;

/**
 * Environment of the remote backend: the same single-user desktop mode as the local backend of the desktop app
 * (`scripts/qaap-start-electron.mjs`, `resolveQaapPackagedRuntimeEnvironment`). Without it the remote backend acts as a
 * hosted web server and shows the GitHub sign-in gate in the remote window. The backend listens on the server's
 * loopback only and is reached through the SSH tunnel, like Theia's own remote backend (which has no sign-in at all).
 * `isSkipAuthEnabled` still refuses this when the server's shell exports `NODE_ENV=production` or a cloud mode.
 */
export const QAAP_REMOTE_BACKEND_ENV: Readonly<Record<string, string>> = {
    QAAP_SKIP_AUTH: '1',
    QAAP_DESKTOP: '1',
    // Lets the remote window reach the desktop app's local backend (see `QAAP_REMOTE_BACKEND_CONNECT_SOURCES`).
    QAAP_REMOTE_BACKEND: '1',
};

/** `NAME=value ` assignments in front of the command (POSIX shells only; the values are fixed, never user input). */
export function qaapRemoteBackendEnvPrefix(platform: RemotePlatform): string {
    if (platform.os === OS.Type.Windows) {
        return '';
    }
    return Object.entries(QAAP_REMOTE_BACKEND_ENV).map(([name, value]) => `${name}=${value} `).join('');
}

/** The arguments Qaap starts the remote backend with, before the `RemoteCliContribution` additions. */
export function qaapRemoteBackendArgs(port: number | undefined): string[] {
    return [`--hostname=${QAAP_REMOTE_BACKEND_HOSTNAME}`, `--port=${port ?? 0}`, '--remote'];
}

/**
 * Starts the remote backend on the loopback interface only. Theia's `startApplication` is not parameterised, so
 * the method is reproduced with the hostname and the port regex changed; everything else in the setup
 * (platform detection, Node and application installation) is Theia's.
 */
@injectable()
export class QaapRemoteSetupService extends RemoteSetupService {

    /**
     * Platforms for which Theia publishes `native-dependencies-<os>-<arch>.zip` in its GitHub release (checked for
     * v1.73.0: linux-x64, darwin-x64, darwin-arm64 and win32-x64; there is no linux-arm64). Without that zip the
     * remote backend has no node-pty, watcher or ripgrep, so the setup stops before it uploads Node.js and the app.
     */
    protected readonly nativeDependencyPlatforms: ReadonlySet<string> = new Set(['linux-x64', 'darwin-x64', 'darwin-arm64', 'win32-x64']);

    /** Build id of the local application, computed once (see {@link getRemoteAppName}). */
    protected remoteBuildId: string | undefined;

    /**
     * Theia names the server-side folder `.<name>-<version>-remote` and uploads the application only when its `lib`
     * folder is missing, so a new desktop build with the same version kept running the old backend on every server
     * it had already used. Qaap adds a short id of the local backend bundle: a changed build gets a fresh folder and is
     * uploaded again; an unchanged one reuses the folder as before.
     */
    protected override getRemoteAppName(): string {
        const base = super.getRemoteAppName();
        const buildId = this.remoteBuildId ??= this.computeRemoteBuildId();
        return buildId ? `${base.replace(/-remote$/, '')}-${buildId}-remote` : base;
    }

    /** First 10 hex characters of SHA-256 over the size and mtime of `lib/backend/main.js`; empty when unreadable. */
    protected computeRemoteBuildId(): string {
        try {
            const stat = fs.statSync(path.join(this.applicationPackage.projectPath, 'lib', 'backend', 'main.js'));
            return crypto.createHash('sha256').update(`${stat.size}:${stat.mtimeMs}`).digest('hex').slice(0, 10);
        } catch {
            return '';
        }
    }

    protected override async detectRemotePlatform(connection: RemoteConnection): Promise<RemotePlatform> {
        const platform = await super.detectRemotePlatform(connection);
        this.assertNativeDependenciesPublished(platform);
        return platform;
    }

    /** Fails early, with the reason, instead of after minutes of uploading to a server that cannot run the backend. */
    protected assertNativeDependenciesPublished(platform: RemotePlatform): void {
        const os = platform.os === OS.Type.Windows ? 'win32' : platform.os === OS.Type.OSX ? 'darwin' : 'linux';
        const name = `${os}-${platform.arch}`;
        if (!this.nativeDependencyPlatforms.has(name)) {
            throw new Error(
                `Qaap cannot set up a remote ${name} server yet: the native dependencies of the remote backend (terminal, file watcher, search) `
                + `are only published for ${Array.from(this.nativeDependencyPlatforms).join(', ')}. `
                + 'Use an x86_64 Linux server for now.'
            );
        }
    }

    protected override async startApplication(connection: RemoteConnection, platform: RemotePlatform, remotePath: string, nodeDir: string): Promise<number> {
        const nodeExecutable = this.scriptService.joinPath(platform, nodeDir, ...(platform.os === OS.Type.Windows ? ['node.exe'] : ['bin', 'node']));
        const mainJsFile = this.scriptService.joinPath(platform, remotePath, 'lib', 'backend', 'main.js');
        let prefix = '';
        if (platform.os === OS.Type.Windows) {
            // We might need to switch to PowerShell beforehand on Windows
            prefix = this.scriptService.exec(platform) + ' ';
        }
        const remoteContext: RemoteCliContext = {
            platform,
            directory: remotePath
        };
        const args = qaapRemoteBackendArgs(connection.remotePort);
        for (const cli of this.cliContributions.getContributions()) {
            if (cli.enhanceArgs) {
                args.push(...await cli.enhanceArgs(remoteContext));
            }
        }
        // Change to the remote application path and start a node process with the copied main.js file
        // This way, our current working directory is set as expected
        const result = await connection.execPartial(`${prefix}cd "${remotePath}";${qaapRemoteBackendEnvPrefix(platform)}${nodeExecutable}`,
            stdout => QAAP_REMOTE_LISTENING_REGEX.test(stdout),
            [mainJsFile, ...args]);

        const match = QAAP_REMOTE_LISTENING_REGEX.exec(result.stdout);
        if (!match) {
            throw new Error('Could not start remote system: ' + result.stderr);
        }
        return Number(match[1]);
    }
}
