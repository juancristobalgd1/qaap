'use strict';
const fs = require('fs');
const path = require('path');

const runDir = path.resolve(__dirname, '..');
const stateDir = path.join(runDir, 'state');

function readState(name) {
    try {
        return JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'));
    } catch {
        return undefined;
    }
}

function writeState(name, value) {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, name), JSON.stringify(value, undefined, 4));
}

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function write(fd, text) {
    const buffer = Buffer.from(text);
    let offset = 0;
    while (offset < buffer.length) {
        try {
            offset += fs.writeSync(fd, buffer, offset);
        } catch (error) {
            if (error.code !== 'EAGAIN') {
                return; // the reader went away (e.g. `| head`)
            }
            sleep(5);
        }
    }
}
const out = line => write(1, `${line}\n`);
const err = line => write(2, `${line}\n`);

/** Set by the workspace helpers: `outer` means the command acted on the checkout around the current worktree. */
const details = { outer: false };

/** Runs `main`, records the call and exits with its return value. */
function command(name, main, argv = process.argv.slice(2)) {
    const context = { cwd: process.cwd(), stale: false };
    details.outer = false;
    let code;
    try {
        code = main(argv, context) ?? 0;
    } catch (error) {
        err(`${name}: ${error.message}`);
        code = 1;
    }
    try {
        fs.mkdirSync(stateDir, { recursive: true });
        const entry = { t: Date.now(), name, argv, cwd: context.cwd, exit: code, stale: context.stale, outer: details.outer };
        fs.appendFileSync(path.join(stateDir, 'calls.jsonl'), `${JSON.stringify(entry)}\n`);
    } catch {
        // logging must never break a command
    }
    process.exit(code);
}

module.exports = { runDir, stateDir, readState, writeState, sleep, out, err, command, details };
