// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { generateUuid } from '@theia/core/lib/common/uuid';
import { Deferred } from '@theia/core/lib/common/promise-util';
import { inject, injectable } from '@theia/core/shared/inversify';
import { RemoteSSHConnection, RemoteSSHConnectionProviderImpl } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import * as ssh2 from 'ssh2';
import { QaapHostKeyInfo, QaapHostKeyPrompt, QaapHostKeyVerifier } from './qaap-host-key-verifier';
import { QaapKnownHosts, QaapSshHostTarget, qaapSshHostKeyAlgorithms } from './qaap-known-hosts';

const DEFAULT_SSH_PORT = 22;

/**
 * Theia's SSH provider accepts any host key, which leaves the connection (and the Node backend it uploads and
 * starts) open to a man in the middle. This subclass passes ssh2 a `hostVerifier` that checks
 * `~/.ssh/known_hosts` and asks the user about unknown hosts, and refuses changed keys outright.
 *
 * Everything else (config matching, authentication, the connection object) is Theia's.
 */
@injectable()
export class QaapRemoteSSHConnectionProvider extends RemoteSSHConnectionProviderImpl implements QaapHostKeyPrompt {

    @inject(QaapHostKeyVerifier)
    protected readonly hostKeyVerifier: QaapHostKeyVerifier;

    @inject(QaapKnownHosts)
    protected readonly knownHosts: QaapKnownHosts;

    /**
     * Theia's version casts `record.host` to a string, but `ssh-config` returns the patterns of a `Host` line with
     * several names (`Host qaap-vps 203.0.113.7`) as an array, and `.replace` then throws ("host.replace is not a
     * function"), so no host of such a line can be opened. Here the pattern that matches the requested name is used.
     */
    override async matchSSHConfigHost(host: string, user?: string, customConfigFile?: string): Promise<Record<string, string | string[]> | undefined> {
        const sshConfig = await this.doGetSSHConfig(customConfigFile);
        const [name, port] = host.trim().split(':');
        const record: Record<string, string | string[]> = Object.fromEntries(
            Object.entries(sshConfig.compute(name)).map(([key, value]) => [key.toLowerCase(), value as string | string[]])
        );
        if (record.host) {
            const patterns = Array.isArray(record.host) ? record.host : [record.host];
            for (const pattern of patterns) {
                const match = name.match(QaapRemoteSSHConnectionProvider.hostPatternRegExp(pattern));
                if (match) {
                    record.host = pattern;
                    if (typeof record.hostname === 'string') {
                        record.hostname = record.hostname.replace('%h', match[1] ?? name);
                    }
                    break;
                }
            }
            if (Array.isArray(record.host)) {
                // No pattern matched the requested name literally: keep the first one, as a single string.
                record.host = record.host[0] ?? name;
            }
            if (port) {
                record.port = port;
            }
        }
        return record;
    }

    /** The `ssh_config` host pattern as an anchored RegExp (`*` and `?` wildcards; the first `*` is captured, as upstream does). */
    static hostPatternRegExp(pattern: string): RegExp {
        return new RegExp('^' + pattern
            .replace(/([^\w\*\?])/g, '\\$1')
            .replace(/([\?]+)/g, (...m) => '(' + '.'.repeat(m[1].length) + ')')
            .replace(/\*/g, '(.+)') + '$');
    }

    override async establishSSHConnection(host: string, user: string, customConfigFile?: string): Promise<RemoteSSHConnection> {
        const deferred = new Deferred<RemoteSSHConnection>();
        const sshClient = new ssh2.Client();
        const sshHostConfig = await this.matchSSHConfigHost(host, user, customConfigFile);
        const identityFiles = await this.identityFileCollector.gatherIdentityFiles(undefined, <string[]>sshHostConfig?.identityfile);

        let compress = false;
        if (sshHostConfig) {
            if (!user && sshHostConfig.user) {
                user = <string>sshHostConfig.user;
            }
            if (sshHostConfig.hostname) {
                host = sshHostConfig.hostname + ':' + (sshHostConfig.port || String(DEFAULT_SSH_PORT));
            } else if (sshHostConfig.port) {
                host = sshHostConfig.host + ':' + (sshHostConfig.port || String(DEFAULT_SSH_PORT));
            }
            compress = !!sshHostConfig.compression && (<string>sshHostConfig.compression).toLowerCase() === 'yes';
        }
        const hostUrl = new URL(`ssh://${host}`);
        const target: QaapSshHostTarget = {
            host: hostUrl.hostname.replace(/^\[(.*)\]$/, '$1'),
            port: hostUrl.port ? parseInt(hostUrl.port, 10) : DEFAULT_SSH_PORT
        };
        const algorithms = await this.getAlgorithms(target, compress);
        const sshAuthHandler = this.getAuthHandler(user, hostUrl.hostname, identityFiles);
        let hostKeyFailure: Error | undefined;
        sshClient
            .on('ready', async () => {
                const connection = new RemoteSSHConnection({
                    client: sshClient,
                    id: generateUuid(),
                    name: hostUrl.hostname,
                    type: 'SSH'
                });
                try {
                    await this.testConnection(connection);
                    deferred.resolve(connection);
                } catch (err) {
                    deferred.reject(err);
                }
            }).on('end', () => {
                this.logger.info(`Ended remote connection to host '${user}@${hostUrl.hostname}'`);
            }).on('error', err => {
                deferred.reject(hostKeyFailure ?? err);
            }).on('close', () => {
                if (deferred.state === 'unresolved') {
                    deferred.reject(hostKeyFailure ?? new Error(`Connection to ${hostUrl.hostname} closed before it was established.`));
                }
            }).connect({
                host: hostUrl.hostname,
                port: hostUrl.port ? parseInt(hostUrl.port, 10) : undefined,
                username: user,
                algorithms,
                // No `hostHash`: the verifier receives the raw host key blob.
                hostVerifier: (key: Buffer, verify: (valid: boolean) => void): void => {
                    this.hostKeyVerifier.verify(target, key, this).then(verdict => {
                        if (!verdict.accepted) {
                            hostKeyFailure = new Error(verdict.reason ?? 'Host key verification failed.');
                        }
                        verify(verdict.accepted);
                    }, error => {
                        hostKeyFailure = error instanceof Error ? error : new Error(String(error));
                        verify(false);
                    });
                },
                authHandler: (methodsLeft, successes, callback) => (sshAuthHandler(methodsLeft, successes, callback), undefined)
            });
        return deferred.promise;
    }

    /**
     * Prefers the host key types already recorded for the host (OpenSSH does the same), so a server that offers
     * several key types is verified against the key we know instead of looking like a new host.
     */
    protected async getAlgorithms(target: QaapSshHostTarget, compress: boolean): Promise<ssh2.Algorithms> {
        const algorithms: ssh2.Algorithms = {};
        if (compress) {
            algorithms.compress = ['zlib@openssh.com', 'zlib'];
        }
        const known = await this.knownHosts.knownKeyTypes(target);
        if (known.length > 0) {
            algorithms.serverHostKey = {
                prepend: known.flatMap(keyType => qaapSshHostKeyAlgorithms(keyType)) as ssh2.ServerHostKeyAlgorithm[]
            } as ssh2.AlgorithmList<ssh2.ServerHostKeyAlgorithm>;
        }
        return algorithms;
    }

    async confirmUnknownHost(info: QaapHostKeyInfo, knownKeyTypes?: readonly string[]): Promise<boolean> {
        const hostLabel = this.hostLabel(info);
        const description = knownKeyTypes?.length
            ? `${hostLabel} is known with a different key type (${knownKeyTypes.join(', ')}). Check the fingerprint before trusting this one.`
            : `The authenticity of host ${hostLabel} can't be established.`;
        const selection = await this.quickInputService.showQuickPick([
            {
                id: 'trust',
                label: 'Yes, trust this host and continue',
                description: `${info.keyType} key fingerprint is ${info.fingerprint}`,
                detail: 'The key is saved to ~/.ssh/known_hosts. Compare the fingerprint with `ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub` on the server.'
            },
            { id: 'cancel', label: 'No, cancel the connection' }
        ], {
            title: 'Are you sure you want to continue connecting?',
            placeholder: description,
            ignoreFocusOut: true
        });
        return selection?.id === 'trust';
    }

    async reportChangedHostKey(info: QaapHostKeyInfo, knownFingerprints: readonly string[]): Promise<void> {
        this.messageService.error([
            `WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED for ${this.hostLabel(info)}!`,
            'Someone could be eavesdropping on you right now (man-in-the-middle attack), or the host key was just changed.',
            `The ${info.keyType} key presented is ${info.fingerprint}; known_hosts has ${knownFingerprints.join(', ')}.`,
            'The connection was refused. If the change is expected, remove the old entry with `ssh-keygen -R <host>` and connect again.'
        ].join(' '));
    }

    async reportRevokedHostKey(info: QaapHostKeyInfo): Promise<void> {
        this.messageService.error(`The ${info.keyType} host key of ${this.hostLabel(info)} (${info.fingerprint}) is revoked in known_hosts. The connection was refused.`);
    }

    protected hostLabel(info: QaapHostKeyInfo): string {
        return info.target.port === DEFAULT_SSH_PORT ? info.target.host : `${info.target.host}:${info.target.port}`;
    }
}
