// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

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
        const result = await connection.execPartial(`${prefix}cd "${remotePath}";${nodeExecutable}`,
            stdout => QAAP_REMOTE_LISTENING_REGEX.test(stdout),
            [mainJsFile, ...args]);

        const match = QAAP_REMOTE_LISTENING_REGEX.exec(result.stdout);
        if (!match) {
            throw new Error('Could not start remote system: ' + result.stderr);
        }
        return Number(match[1]);
    }
}
