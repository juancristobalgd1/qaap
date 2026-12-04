// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { CancellationTokenSource, CancellationToken } from '@theia/core/lib/common/cancellation';
import { generateUuid } from '@theia/core/lib/common/uuid';
import { Deferred } from '@theia/core/lib/common/promise-util';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { RemoteSSHConnection, RemoteSSHConnectionProviderImpl } from '@theia/remote/lib/electron-node/ssh/remote-ssh-connection-provider';
import { RemoteSSHConnectionProviderOptions } from '@theia/remote/lib/electron-common/remote-ssh-connection-provider';
import { RemoteStatusReport } from '@theia/remote/lib/electron-node/remote-types';
import * as net from 'net';
import * as ssh2 from 'ssh2';
import { qaapIsHostKeyAnswer, qaapTrustsHostKey, QaapRemoteSshPromptClient } from '../common/qaap-remote-ssh-prompts';
import { QaapRemoteSshProgress, qaapSshProgressStepFromMessage } from '../common/qaap-remote-ssh-progress';
import { QaapRemoteConnectionTokens } from './qaap-remote-connection-credentials';
import { QaapRemoteSSHConnection } from './qaap-remote-ssh-connection';
import { QaapSshProgressReporter } from './qaap-remote-ssh-progress-reporter';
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

    /** The credentials of each live connection's backend, by tunnel port. */
    @inject(QaapRemoteConnectionTokens)
    protected readonly connectionTokens: QaapRemoteConnectionTokens;

    /** The person at the frontend: the "Open SSH server" dialog, or quick input boxes when no dialog is open. */
    @inject(QaapRemoteSshPromptClient)
    protected readonly promptClient: QaapRemoteSshPromptClient;

    protected handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS;
    protected hostKeyConfirmationTimeoutMs = DEFAULT_HOST_KEY_CONFIRMATION_TIMEOUT_MS;

    /**
     * Theia asks for key passphrases, passwords and keyboard-interactive answers through `quickInputService.input`
     * (the frontend's quick input, over the connection). Those questions go through {@link promptClient} instead, so
     * the dialog that started the connection can show them; with no dialog open the frontend still uses the quick input.
     * `input` is the only member of the service the upstream provider uses.
     */
    @postConstruct()
    protected initPromptRouting(): void {
        Object.assign(this, {
            quickInputService: {
                input: (options?: { title?: string; password?: boolean }, token?: CancellationToken): Promise<string | undefined> =>
                    this.promptClient.askInput({ title: options?.title ?? '', secret: !!options?.password }, token)
            }
        });
    }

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

    /**
     * Theia's version (it is short), with a `report` that also tells the dialog which stage the connection is in and,
     * while a file goes up, how far. The notification Theia shows stays: it is all a user of
     * `SSH: Connect to Host…` sees.
     */
    override async establishConnection(options: RemoteSSHConnectionProviderOptions): Promise<string> {
        const progress = await this.messageService.showProgress({
            text: 'Remote SSH'
        });
        const reporter = new QaapSshProgressReporter(update => this.sendProgress(update));
        const report: RemoteStatusReport = message => {
            progress.report({ message });
            const step = qaapSshProgressStepFromMessage(message);
            if (step) {
                reporter.step(step);
            }
        };
        report('Connecting to remote system...');
        try {
            const remote = await this.establishSSHConnection(options.host, options.user, options.customConfigFile);
            if (remote instanceof QaapRemoteSSHConnection) {
                remote.uploadObserver = (step, transferred, total) => reporter.upload(step, transferred, total);
            }
            await this.remoteSetup.setup({
                connection: remote,
                report,
                nodeDownloadTemplate: options.nodeDownloadTemplate
            });
            if (!(remote instanceof QaapRemoteSSHConnection) || !remote.connectionCredentials) {
                // The setup always makes them; a backend that nobody can authenticate to must not be opened.
                remote.dispose();
                throw new Error('The remote backend started without a connection token.');
            }
            const credentials = remote.connectionCredentials;
            const registration = this.remoteConnectionService.register(remote);
            const server = await this.serverProvider.getProxyServer(socket => {
                remote.forwardOut(socket);
            });
            remote.onDidDisconnect(() => {
                server.close();
                registration.dispose();
                this.connectionTokens.forget(remote.localPort);
            });
            const localPort = (server.address() as net.AddressInfo).port;
            remote.localPort = localPort;
            // The window opened for this connection asks for the token (`QaapRemoteConnectionTokenService`).
            this.connectionTokens.register(localPort, credentials);
            return localPort.toString();
        } finally {
            progress.cancel();
        }
    }

    /** Fire and forget: progress must not slow the upload down, and a frontend that cannot take it must not fail the connection. */
    protected sendProgress(update: QaapRemoteSshProgress): void {
        try {
            this.promptClient.reportProgress(update).catch(error => this.logger.debug('Could not report the SSH progress', error));
        } catch (error) {
            this.logger.debug('Could not report the SSH progress', error);
        }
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
                const connection = new QaapRemoteSSHConnection({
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
     * Asks the person at the frontend; the answer has to be `yes` or the fingerprint (see {@link qaapTrustsHostKey}),
     * evaluated here so that the verdict never depends on the frontend's reading of the answer.
     */
    async confirmUnknownHost(info: QaapHostKeyInfo, knownKeyTypes?: readonly string[], token?: CancellationToken): Promise<boolean> {
        const answer = await this.promptClient.askHostKeyConfirmation({
            host: info.target.host,
            port: info.target.port,
            keyType: info.keyType,
            fingerprint: info.fingerprint,
            knownKeyTypes: knownKeyTypes?.length ? [...knownKeyTypes] : undefined
        }, token);
        return qaapTrustsHostKey(answer, info.fingerprint);
    }

    /** Whether `answer` is something the host-key question accepts as an answer (`yes`, `no` or the fingerprint). */
    static isHostKeyAnswer(answer: string, info: QaapHostKeyInfo): boolean {
        return qaapIsHostKeyAnswer(answer, info.fingerprint);
    }

    /** `yes` (any case) or the fingerprint, with or without its `SHA256:` prefix, trusts the key. Everything else does not. */
    static trustsHostKey(answer: string | undefined, info: QaapHostKeyInfo): boolean {
        return qaapTrustsHostKey(answer, info.fingerprint);
    }

    async reportChangedHostKey(info: QaapHostKeyInfo, knownFingerprints: readonly string[]): Promise<void> {
        await this.notifyRefusal({
            kind: 'changed',
            host: info.target.host,
            port: info.target.port,
            keyType: info.keyType,
            fingerprint: info.fingerprint,
            knownFingerprints: [...knownFingerprints]
        });
    }

    async reportRevokedHostKey(info: QaapHostKeyInfo): Promise<void> {
        await this.notifyRefusal({ kind: 'revoked', host: info.target.host, port: info.target.port, keyType: info.keyType, fingerprint: info.fingerprint });
    }

    /** The refusal itself does not depend on the notification: if the frontend cannot show it, the connection error still carries the reason. */
    protected async notifyRefusal(refusal: Parameters<QaapRemoteSshPromptClient['notifyHostKeyRefused']>[0]): Promise<void> {
        try {
            await this.promptClient.notifyHostKeyRefused(refusal);
        } catch (error) {
            this.logger.warn('Could not tell the user that a host key was refused', error);
        }
    }

}
