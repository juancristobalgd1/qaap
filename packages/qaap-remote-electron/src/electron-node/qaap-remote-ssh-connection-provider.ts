// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CancellationTokenSource, CancellationToken } from '@theia/core/lib/common/cancellation';
import { nls } from '@theia/core/lib/common/nls';
import { generateUuid } from '@theia/core/lib/common/uuid';
import { Deferred } from '@theia/core/lib/common/promise-util';
import { inject, injectable } from '@theia/core/shared/inversify';
import { RemoteSSHConnection, RemoteSSHConnectionProviderImpl } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import * as ssh2 from 'ssh2';
import { QaapHostKeyInfo, QaapHostKeyPrompt, QaapHostKeyVerifier } from './qaap-host-key-verifier';
import { QaapKnownHosts, QaapSshHostTarget, qaapHostKeyOptionsFromConfig, qaapSshHostKeyAlgorithms } from './qaap-known-hosts';

const DEFAULT_SSH_PORT = 22;

/** ssh2's own default for reaching `ready` (TCP, handshake and authentication); here it excludes the time spent on the host-key question. */
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 20_000;
/** How long the user has to answer the host-key question before the attempt is abandoned. */
const DEFAULT_HOST_KEY_CONFIRMATION_TIMEOUT_MS = 5 * 60_000;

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

    protected handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS;
    protected hostKeyConfirmationTimeoutMs = DEFAULT_HOST_KEY_CONFIRMATION_TIMEOUT_MS;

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
            port: hostUrl.port ? parseInt(hostUrl.port, 10) : DEFAULT_SSH_PORT,
            ...qaapHostKeyOptionsFromConfig(sshHostConfig)
        };
        const algorithms = await this.getAlgorithms(target, compress);
        const sshAuthHandler = this.getAuthHandler(user, hostUrl.hostname, identityFiles);

        // ssh2's `readyTimeout` (20 s from `connect`) would also count the time the user takes over the host-key
        // question, and cut the connection under their fingers. Its timer is off (`readyTimeout: 0`) and this one
        // runs while ssh2 works, pauses for the question (with its own, much longer, limit) and resumes after it.
        let timer: ReturnType<typeof setTimeout> | undefined;
        let failure: Error | undefined;
        const cancellation = new CancellationTokenSource();
        const stopTimer = (): void => {
            if (timer) {
                clearTimeout(timer);
                timer = undefined;
            }
        };
        const startTimer = (ms: number, message: string): void => {
            stopTimer();
            timer = setTimeout(() => {
                failure ??= new Error(message);
                cancellation.cancel();
                sshClient.destroy();
            }, ms);
        };
        // The connection is gone (closed, failed or timed out): close the host-key question that may still be open.
        const connectionGone = (): void => {
            stopTimer();
            cancellation.cancel();
        };

        sshClient
            .on('ready', async () => {
                stopTimer();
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
                connectionGone();
                deferred.reject(failure ?? err);
            }).on('close', () => {
                connectionGone();
                if (deferred.state === 'unresolved') {
                    deferred.reject(failure ?? new Error(`Connection to ${hostUrl.hostname} closed before it was established.`));
                }
            });

        const config: ssh2.ConnectConfig = {
            host: hostUrl.hostname,
            port: hostUrl.port ? parseInt(hostUrl.port, 10) : undefined,
            username: user,
            algorithms,
            readyTimeout: 0,
            // No `hostHash`: the verifier receives the raw host key blob.
            hostVerifier: (key: Buffer, verify: (valid: boolean) => void): void => {
                startTimer(this.hostKeyConfirmationTimeoutMs, `Timed out waiting for the host key of ${hostUrl.hostname} to be confirmed.`);
                const answer = (accepted: boolean, refusal?: Error): void => {
                    if (cancellation.token.isCancellationRequested) {
                        // The socket is already gone (closed, failed or timed out, which has its own error): nobody to answer.
                        return;
                    }
                    stopTimer();
                    if (refusal) {
                        failure = refusal;
                    }
                    if (accepted) {
                        startTimer(this.handshakeTimeoutMs, `Timed out connecting to ${hostUrl.hostname} after its host key was verified.`);
                    }
                    verify(accepted);
                };
                this.hostKeyVerifier.verify(target, key, this, cancellation.token).then(
                    verdict => answer(verdict.accepted, verdict.accepted ? undefined : new Error(verdict.reason ?? 'Host key verification failed.')),
                    error => answer(false, error instanceof Error ? error : new Error(String(error)))
                );
            },
            authHandler: (methodsLeft, successes, callback) => (sshAuthHandler(methodsLeft, successes, callback), undefined)
        };
        startTimer(this.handshakeTimeoutMs, `Timed out connecting to ${hostUrl.hostname}.`);
        try {
            this.connectClient(sshClient, config);
        } catch (error) {
            connectionGone();
            deferred.reject(error);
        }
        return deferred.promise;
    }

    /**
     * ssh2 validates the algorithm lists in `connect` and throws on a host key type it does not know; the
     * preferred types come from known_hosts, so one it cannot use must not block the host: connect again with
     * ssh2's own defaults (the verifier still checks whichever key the server presents).
     */
    protected connectClient(client: ssh2.Client, config: ssh2.ConnectConfig): void {
        try {
            client.connect(config);
        } catch (error) {
            if (!config.algorithms?.serverHostKey) {
                throw error;
            }
            const { serverHostKey: _ignored, ...algorithms } = config.algorithms;
            client.connect({ ...config, algorithms });
        }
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
        // Only types ssh2 can negotiate: it throws on any other (a `sk-ssh-ed25519@openssh.com` line in known_hosts
        // would otherwise make the host impossible to connect to).
        const preferred = Array.from(new Set(known.flatMap(keyType => qaapSshHostKeyAlgorithms(keyType))));
        if (preferred.length > 0) {
            algorithms.serverHostKey = {
                prepend: preferred as ssh2.ServerHostKeyAlgorithm[]
            } as ssh2.AlgorithmList<ssh2.ServerHostKeyAlgorithm>;
        }
        return algorithms;
    }

    /**
     * Like OpenSSH, the user has to type `yes` (or paste the fingerprint): a default button that Enter accepts would
     * make trusting an unknown key the path of least resistance. Anything else, `no` and Escape included, refuses.
     */
    async confirmUnknownHost(info: QaapHostKeyInfo, knownKeyTypes?: readonly string[], token?: CancellationToken): Promise<boolean> {
        const hostLabel = this.hostLabel(info);
        const description = knownKeyTypes?.length
            ? `WARNING: ${hostLabel} is already known with a different key type (${knownKeyTypes.join(', ')}) but now presents a ${info.keyType} key. `
                + 'This can be a legitimate new key, but it is also what a man-in-the-middle attack looks like: do not continue unless you can verify the fingerprint with the server\'s administrator.'
            : `The authenticity of host ${hostLabel} can't be established.`;
        const answer = await this.quickInputService.input({
            title: nls.localize('qaap/remote/ssh/hostKeyTitle', 'Are you sure you want to continue connecting?'),
            prompt: `${description} The ${info.keyType} key fingerprint is ${info.fingerprint}. `
                + 'Compare it with `ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub` on the server. '
                + 'Type "yes" to trust this host and save its key to ~/.ssh/known_hosts, or paste the fingerprint; anything else cancels.',
            placeHolder: nls.localize('qaap/remote/ssh/hostKeyPlaceholder', 'Type yes, or paste the fingerprint'),
            ignoreFocusLost: true,
            validateInput: async value => QaapRemoteSSHConnectionProvider.isHostKeyAnswer(value, info)
                ? undefined
                : nls.localize('qaap/remote/ssh/hostKeyAnswerHint', 'Type "yes" to continue, "no" to cancel, or paste the fingerprint.')
        }, token);
        return QaapRemoteSSHConnectionProvider.trustsHostKey(answer, info);
    }

    /** Whether `answer` is something the host-key question accepts as an answer (`yes`, `no` or the fingerprint). */
    static isHostKeyAnswer(answer: string, info: QaapHostKeyInfo): boolean {
        return answer.trim().toLowerCase() === 'no' || QaapRemoteSSHConnectionProvider.trustsHostKey(answer, info);
    }

    /** `yes` (any case) or the fingerprint, with or without its `SHA256:` prefix, trusts the key. Everything else does not. */
    static trustsHostKey(answer: string | undefined, info: QaapHostKeyInfo): boolean {
        const value = answer?.trim();
        if (!value) {
            return false;
        }
        return value.toLowerCase() === 'yes' || value === info.fingerprint || `SHA256:${value}` === info.fingerprint;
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
