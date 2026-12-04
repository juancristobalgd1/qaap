#!/usr/bin/env node
// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************
'use strict';
/**
 * Manual E2E for Qaap's SSH host-key verification against a REAL sshd (for example the `linuxserver/openssh-server`
 * container of the package README). It runs the compiled `QaapHostKeyVerifier` exactly as the desktop app does and
 * then executes a command on the server. It never touches `~/.ssh/known_hosts`: it uses `--known-hosts <file>`.
 *
 *   npx tsc -b packages/qaap-remote-electron
 *   node packages/qaap-remote-electron/scripts/qaap-ssh-host-key-e2e.js \
 *       --host 127.0.0.1 --port 2222 --user qaap --key /tmp/qaap-e2e/id_ed25519 \
 *       --known-hosts /tmp/qaap-e2e/known_hosts [--trust | --deny] [--command "ss -ltn"]
 *
 * First run (empty known_hosts): prints the SHA256 fingerprint and asks, like the app. `--trust` / `--deny` answer for you.
 * Second run: connects silently. After recreating the container (new host key): refused with "REMOTE HOST IDENTIFICATION HAS CHANGED".
 * Exit code: 0 connected, 2 host key refused, 1 any other failure.
 */
const fs = require('fs');
const readline = require('readline');
const ssh2 = require('ssh2');
const { QaapHostKeyVerifier } = require('../lib/electron-node/qaap-host-key-verifier');
const { QaapKnownHosts } = require('../lib/electron-node/qaap-known-hosts');

function parseArguments(argv) {
    const options = { host: '127.0.0.1', port: 22, command: 'echo connected as $(whoami) on $(hostname)' };
    for (let i = 0; i < argv.length; i++) {
        const flag = argv[i];
        if (flag === '--trust' || flag === '--deny') {
            options.answer = flag === '--trust';
        } else if (['--host', '--port', '--user', '--key', '--known-hosts', '--command', '--passphrase'].includes(flag)) {
            const value = argv[++i];
            options[flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = flag === '--port' ? Number(value) : value;
        } else {
            throw new Error(`Unknown argument ${flag}`);
        }
    }
    for (const required of ['user', 'key', 'knownHosts']) {
        if (!options[required]) {
            throw new Error(`Missing --${required.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}`);
        }
    }
    return options;
}

async function ask(question) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise(resolve => rl.question(question, resolve));
    rl.close();
    return /^y(es)?$/i.test(answer.trim());
}

async function main() {
    const options = parseArguments(process.argv.slice(2));
    const userFile = options.knownHosts;
    class FileKnownHosts extends QaapKnownHosts {
        getUserFile() { return userFile; }
        getGlobalFiles() { return []; }
    }
    const knownHosts = new FileKnownHosts();
    const verifier = new QaapHostKeyVerifier();
    verifier.knownHosts = knownHosts;
    const target = { host: options.host, port: options.port };
    const prompt = {
        async confirmUnknownHost(info, knownKeyTypes) {
            console.log(`The authenticity of host '${info.target.host}:${info.target.port}' can't be established.`);
            if (knownKeyTypes) {
                console.log(`It is known with other key types: ${knownKeyTypes.join(', ')}.`);
            }
            console.log(`${info.keyType} key fingerprint is ${info.fingerprint}.`);
            return options.answer ?? ask('Are you sure you want to continue connecting (yes/no)? ');
        },
        async reportChangedHostKey(info, knownFingerprints) {
            console.error('@@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@@');
            console.error(`Presented ${info.keyType} ${info.fingerprint}; known_hosts has ${knownFingerprints.join(', ')}.`);
        },
        async reportRevokedHostKey(info) {
            console.error(`Host key ${info.fingerprint} is revoked.`);
        }
    };

    const known = await knownHosts.knownKeyTypes(target);
    const algorithms = known.length ? { serverHostKey: { prepend: known } } : undefined;
    let refusal;
    const client = new ssh2.Client();
    const connected = new Promise((resolve, reject) => {
        client.on('ready', resolve).on('error', error => reject(refusal ?? error)).connect({
            host: options.host,
            port: options.port,
            username: options.user,
            privateKey: fs.readFileSync(options.key),
            passphrase: options.passphrase,
            algorithms,
            hostVerifier: (key, verify) => {
                verifier.verify(target, key, prompt).then(verdict => {
                    if (!verdict.accepted) {
                        refusal = new Error(verdict.reason);
                        refusal.hostKeyRefused = true;
                    }
                    verify(verdict.accepted);
                }, error => { refusal = error; verify(false); });
            }
        });
    });
    try {
        await connected;
    } catch (error) {
        console.error(`FAILED: ${error.message}`);
        process.exit(error.hostKeyRefused ? 2 : 1);
    }
    console.log('Host key accepted; authenticated.');
    await new Promise((resolve, reject) => client.exec(options.command, (error, stream) => {
        if (error) {
            return reject(error);
        }
        stream.on('data', data => process.stdout.write(data)).stderr.on('data', data => process.stderr.write(data));
        stream.on('close', resolve);
    }));
    client.end();
}

main().catch(error => {
    console.error(error.message);
    process.exit(1);
});
