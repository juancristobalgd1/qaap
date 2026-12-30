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
import { RemoteSetupOptions, RemoteSetupResult, RemoteSetupService } from '@theia/remote/lib/electron-node/setup/remote-setup-service';
import { QAAP_REMOTE_TOKEN_FILE_ENV, QAAP_REMOTE_TOKEN_FOLDER, QaapRemoteConnectionCredentials } from './qaap-remote-connection-credentials';

/** Folder of the server's home directory that holds the Node.js installs, one per Node.js version, shared by every build. */
export const QAAP_REMOTE_NODE_FOLDER = '.qaap-remote-node';
/**
 * File written inside a Node.js or application folder once its install ran to the end. Its name changes when what an install
 * leaves behind changes, so older installs are redone once: `-2` is the first with `--no-same-owner` (before it, a root
 * login kept the archive's uid 1000 on the files, and the backend then dropped Node's `bin` from the PATH it trusts).
 */
export const QAAP_INSTALLED_MARKER = '.qaap-installed-2';
/** Prefix of the folders an install unpacks into before moving the result into place. */
export const QAAP_STAGING_PREFIX = '.staging-';
/** What the remote scripts print when they succeed (`exec` of Theia's SSH connection reports no exit code). */
const QAAP_OK = 'QAAP_INSTALL_OK';
/** What the existence test prints. */
const QAAP_YES = 'QAAP_YES';
/** A Windows server cannot be given the connection token, and a backend without it is not started. */
export const QAAP_WINDOWS_SERVER_UNSUPPORTED = 'Qaap cannot connect to a Windows server yet: the remote backend needs a connection token that is only delivered to POSIX servers.';

/**
 * Address the remote backend binds to. Theia binds `0.0.0.0`, so anyone who can reach the server could drive its terminals
 * and file system. The SSH tunnel (`direct-tcpip` to `127.0.0.1`) is the only way in Qaap needs; on a shared server the
 * other users can still reach the loopback port, which the connection token (`QaapRemoteConnectionGuard`) closes.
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

/**
 * `NAME=value ` assignments in front of the command (POSIX shells only; the values are fixed, never user input).
 * `tokenFile` is the PATH of the file with the connection credentials: the backend reads it and deletes it. The token
 * itself is never part of the command (a command line is readable by every user of the server).
 */
export function qaapRemoteBackendEnvPrefix(platform: RemotePlatform, nodeBinDirectory?: string, tokenFile?: string): string {
    if (platform.os === OS.Type.Windows) {
        return '';
    }
    const fixed = Object.entries(QAAP_REMOTE_BACKEND_ENV).map(([name, value]) => `${name}=${value} `).join('');
    // The Node.js Qaap uploaded (with its npm) goes first on the backend's PATH: the server may have no Node at all,
    // and the agent installer ("Install Codex", "Install Claude Code") runs `npm install --prefix ~/.qaap/cli`.
    // The directory comes from the setup, which refuses paths with quotes, `$`, backquotes or backslashes.
    const path = nodeBinDirectory && !/["'$`\\\n\r]/.test(nodeBinDirectory) ? `PATH="${nodeBinDirectory}:$PATH" ` : '';
    const token = tokenFile ? `${QAAP_REMOTE_TOKEN_FILE_ENV}="${tokenFile}" ` : '';
    return `${path}${fixed}${token}`;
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

    /**
     * First 10 hex characters of SHA-256 over the size and mtime of `lib/backend/main.js`; empty when unreadable.
     * A production bundle has an entry stub at `main.js` and the backend in `main-app.js`: that file is hashed too, so a new
     * build changes the id even when the stub is the same. Builds without `main-app.js` keep the same id as before.
     */
    protected computeRemoteBuildId(): string {
        try {
            const backendFolder = path.join(this.applicationPackage.projectPath, 'lib', 'backend');
            const hash = crypto.createHash('sha256');
            const entry = fs.statSync(path.join(backendFolder, 'main.js'));
            hash.update(`${entry.size}:${entry.mtimeMs}`);
            const app = path.join(backendFolder, 'main-app.js');
            if (fs.existsSync(app)) {
                const stat = fs.statSync(app);
                hash.update(`main-app.js:${stat.size}:${stat.mtimeMs}`);
            }
            return hash.digest('hex').slice(0, 10);
        } catch {
            return '';
        }
    }

    /**
     * Theia's `setup()` with three changes (the messages passed to `report` are Theia's, word for word: the connection dialog
     * maps them to its steps, see `qaapSshProgressStepFromMessage`):
     *
     * - Node.js lives in `~/.qaap-remote-node/<node directory>`, shared by every build and app folder on the server, instead
     *   of inside each build's folder, so a new build no longer uploads ~30 MB of Node.js again.
     * - Both installs are atomic: the archive is unpacked in a `.staging-*` folder and moved into place, and only then the
     *   `.qaap-installed` marker is written. Theia decides by the existence of `lib` / the Node folder, so an unpack that failed
     *   half way left a folder that every retry took for installed. Here a folder without the marker is installed again.
     * - The commands run in `sh -c` and print a marker when they succeed, since the SSH `exec` of Theia does not report exit codes.
     *
     * A Windows server keeps Theia's behaviour (no POSIX shell to rely on).
     */
    override async setup(options: RemoteSetupOptions): Promise<RemoteSetupResult> {
        const { connection, report, nodeDownloadTemplate } = options;
        report('Identifying remote system...');
        // 1. Identify remote platform
        const platform = await this.detectRemotePlatform(connection);
        if (platform.os === OS.Type.Windows) {
            // Refused before anything is uploaded; `startApplication` refuses it too, as the last line of defence.
            throw new Error(QAAP_WINDOWS_SERVER_UNSUPPORTED);
        }
        // 2. Setup home directory
        const remoteHome = await this.getRemoteHomeDirectory(connection, platform);
        const applicationDirectory = this.scriptService.joinPath(platform, remoteHome, `.${this.getRemoteAppName()}`);
        await this.mkdirRemote(connection, platform, applicationDirectory);
        // 3. Download+copy node for that platform, once per Node.js version and server
        const nodeFileName = this.nodeSetupService.getNodeFileName(platform);
        const nodeDirName = this.nodeSetupService.getNodeDirectoryName(platform);
        const nodeRoot = this.scriptService.joinPath(platform, remoteHome, QAAP_REMOTE_NODE_FOLDER);
        const remoteNodeDirectory = this.scriptService.joinPath(platform, nodeRoot, nodeDirName);
        if (!await this.isInstalledRemote(connection, remoteNodeDirectory)) {
            report('Downloading and installing Node.js on remote...');
            await this.mkdirRemote(connection, platform, nodeRoot);
            // Download the binaries locally and move it via SSH
            const nodeArchive = await this.nodeSetupService.downloadNode(platform, nodeDownloadTemplate);
            const staging = this.scriptService.joinPath(platform, nodeRoot, this.newStagingName());
            await this.installAtomically(connection, platform, staging, async () => {
                await connection.copy(nodeArchive, this.scriptService.joinPath(platform, staging, nodeFileName));
            }, this.buildNodeInstallScript(nodeRoot, staging, nodeFileName, nodeDirName));
        }
        // 4. Copy backend to remote system
        const libDir = this.scriptService.joinPath(platform, applicationDirectory, 'lib');
        if (!await this.isInstalledRemote(connection, applicationDirectory)) {
            report('Installing application on remote...');
            const staging = this.scriptService.joinPath(platform, applicationDirectory, this.newStagingName());
            const applicationArchive = `${this.getRemoteAppName()}.tar`;
            await this.installAtomically(connection, platform, staging, async () => {
                await this.copyService.copyToRemote(connection, platform, this.scriptService.joinPath(platform, staging, applicationArchive));
            }, this.buildApplicationInstallScript(applicationDirectory, staging, applicationArchive));
        }
        // 5. start remote backend
        report('Starting application on remote...');
        const port = await this.startApplication(connection, platform, applicationDirectory, remoteNodeDirectory);
        connection.remotePort = port;
        return {
            applicationDirectory: libDir,
            nodeDirectory: remoteNodeDirectory
        };
    }

    /** A folder name no other connection to the same server uses at the same time. */
    protected newStagingName(): string {
        return `${QAAP_STAGING_PREFIX}${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    }

    /** True when the `.qaap-installed` marker is in `directory`: the install that created it ran to its end. */
    protected async isInstalledRemote(connection: RemoteConnection, directory: string): Promise<boolean> {
        const result = await connection.exec(`sh -c 'test -f ${this.quoteRemotePath(directory + '/' + QAAP_INSTALLED_MARKER)} && echo ${QAAP_YES}'`);
        return result.stdout.includes(QAAP_YES);
    }

    /** Creates `staging`, runs `upload` into it and then `script`; the staging folder is removed when anything fails. */
    protected async installAtomically(connection: RemoteConnection, platform: RemotePlatform, staging: string, upload: () => Promise<void>, script: string): Promise<void> {
        try {
            await this.mkdirRemote(connection, platform, staging);
            await upload();
            const result = await connection.exec(`sh -c '${script}'`);
            if (!result.stdout.includes(QAAP_OK)) {
                throw new Error('Failed to install on the remote system: ' + (result.stderr.trim() || result.stdout.trim() || 'no output'));
            }
        } catch (error) {
            await connection.exec(`rm -rf ${this.quoteRemotePath(staging)}`).catch(() => undefined);
            throw error;
        }
    }

    /**
     * Unpacks the Node.js archive in `staging` and moves its folder to `<nodeRoot>/<nodeDirName>` with the marker already
     * inside, so the folder only ever appears complete. Whatever an earlier failed attempt left at that name is replaced.
     */
    protected buildNodeInstallScript(nodeRoot: string, staging: string, archiveName: string, nodeDirName: string): string {
        const [root, stagingDir, archive, target] = [nodeRoot, staging, `${staging}/${archiveName}`, `${nodeRoot}/${nodeDirName}`].map(item => this.quoteRemotePath(item));
        const unpacked = this.quoteRemotePath(`${staging}/${nodeDirName}`);
        const marker = this.quoteRemotePath(`${staging}/${nodeDirName}/${QAAP_INSTALLED_MARKER}`);
        return [
            'set -e',
            this.cleanStaleStaging(root),
            `tar --no-same-owner -xf ${archive} -C ${stagingDir}`,
            `touch ${marker}`,
            `rm -rf ${target}`,
            `mv ${unpacked} ${target}`,
            `rm -rf ${stagingDir}`,
            `echo ${QAAP_OK}`
        ].join('; ');
    }

    /**
     * Unpacks the application archive in `staging/app`, moves every entry into the application directory and writes the
     * marker last. Entries of an earlier failed attempt are replaced one by one.
     */
    protected buildApplicationInstallScript(applicationDirectory: string, staging: string, archiveName: string): string {
        const [directory, stagingDir, archive, unpacked, marker] = [applicationDirectory, staging, `${staging}/${archiveName}`, `${staging}/app`,
            `${applicationDirectory}/${QAAP_INSTALLED_MARKER}`].map(item => this.quoteRemotePath(item));
        // The quoted folder followed by `/*` and `/.[!.]*` (hidden entries): the glob stays outside the quotes.
        const entries = `${unpacked}/* ${unpacked}/.[!.]*`;
        return [
            'set -e',
            this.cleanStaleStaging(directory),
            `mkdir ${unpacked}`,
            `tar --no-same-owner -xf ${archive} -C ${unpacked}`,
            `for e in ${entries}; do [ -e "$e" ] || continue; n=$(basename "$e"); rm -rf ${directory}/"$n"; mv "$e" ${directory}/"$n"; done`,
            `touch ${marker}`,
            `rm -rf ${stagingDir}`,
            `echo ${QAAP_OK}`
        ].join('; ');
    }

    /** Removes the staging folders of attempts abandoned long ago (a live install is never that old). Best effort. */
    protected cleanStaleStaging(quotedDirectory: string): string {
        return `find ${quotedDirectory} -maxdepth 1 -name "${QAAP_STAGING_PREFIX}*" -mmin +720 -exec rm -rf {} + 2>/dev/null || true`;
    }

    /**
     * `path` between double quotes for a POSIX shell. Paths come from the server's home directory; one with a character
     * that is special inside quotes is refused instead of being escaped, as the commands are nested in `sh -c '…'`.
     */
    protected quoteRemotePath(remotePath: string): string {
        if (/["'`$\\\r\n]/.test(remotePath)) {
            throw new Error(`Qaap cannot set up the remote server: the path ${JSON.stringify(remotePath)} contains a character that is not supported.`);
        }
        return `"${remotePath}"`;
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

    /**
     * The credentials of the backend this setup starts: made on first use and kept on the connection, where the provider
     * reads them to hand the token to the window it opens.
     */
    protected credentialsOf(connection: RemoteConnection): QaapRemoteConnectionCredentials {
        const holder = connection as RemoteConnection & { connectionCredentials?: QaapRemoteConnectionCredentials };
        return holder.connectionCredentials ??= QaapRemoteConnectionCredentials.create();
    }

    /**
     * Puts the credentials in a file only the SSH user can read, and returns its path. The folder is made private (0700)
     * BEFORE the file goes into it, so the file is never readable by another user whatever the server's umask is, and then
     * the file itself is made 0600. The file travels over SFTP (encrypted and not a command line); the backend deletes it
     * when it has read it.
     */
    protected async writeConnectionCredentials(connection: RemoteConnection, platform: RemotePlatform, remotePath: string,
        credentials: QaapRemoteConnectionCredentials): Promise<string> {
        const folder = this.scriptService.joinPath(platform, remotePath, QAAP_REMOTE_TOKEN_FOLDER);
        const file = this.scriptService.joinPath(platform, folder, credentials.cookieName);
        const [quotedFolder, quotedFile] = [folder, file].map(item => this.quoteRemotePath(item));
        try {
            const prepared = await connection.exec(`sh -c 'umask 077 && mkdir -p ${quotedFolder} && chmod 700 ${quotedFolder} && `
                // Files an earlier attempt left behind (the backend deletes its own) go too.
                + `{ find ${quotedFolder} -type f -mmin +60 -delete 2>/dev/null; echo ${QAAP_OK}; }'`);
            if (!prepared.stdout.includes(QAAP_OK)) {
                throw new Error(prepared.stderr.trim() || 'the private folder could not be created');
            }
            await connection.copy(Buffer.from(QaapRemoteConnectionCredentials.serialize(credentials), 'utf8'), file);
            const secured = await connection.exec(`sh -c 'chmod 600 ${quotedFile} && echo ${QAAP_OK}'`);
            if (!secured.stdout.includes(QAAP_OK)) {
                throw new Error(secured.stderr.trim() || 'the file could not be made private');
            }
        } catch (error) {
            await connection.exec(`rm -f ${quotedFile}`).catch(() => undefined);
            throw new Error(`Qaap cannot protect the remote backend with a connection token, so it does not start it: ${error instanceof Error ? error.message : String(error)}`);
        }
        return file;
    }

    protected override async startApplication(connection: RemoteConnection, platform: RemotePlatform, remotePath: string, nodeDir: string): Promise<number> {
        if (platform.os === OS.Type.Windows) {
            // The token file and the environment of the start command are POSIX; an unauthenticated backend is not an option.
            throw new Error(QAAP_WINDOWS_SERVER_UNSUPPORTED);
        }
        const nodeExecutable = this.scriptService.joinPath(platform, nodeDir, 'bin', 'node');
        const mainJsFile = this.scriptService.joinPath(platform, remotePath, 'lib', 'backend', 'main.js');
        const tokenFile = await this.writeConnectionCredentials(connection, platform, remotePath, this.credentialsOf(connection));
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
        const nodeBinDirectory = this.scriptService.joinPath(platform, nodeDir, 'bin');
        try {
            const result = await connection.execPartial(`cd "${remotePath}";${qaapRemoteBackendEnvPrefix(platform, nodeBinDirectory, tokenFile)}${nodeExecutable}`,
                stdout => QAAP_REMOTE_LISTENING_REGEX.test(stdout),
                [mainJsFile, ...args]);

            const match = QAAP_REMOTE_LISTENING_REGEX.exec(result.stdout);
            if (!match) {
                throw new Error('Could not start remote system: ' + result.stderr);
            }
            return Number(match[1]);
        } catch (error) {
            // A backend that did not start never read (and so never deleted) the file.
            await connection.exec(`rm -f ${this.quoteRemotePath(tokenFile)}`).catch(() => undefined);
            throw error;
        }
    }
}
