// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/*
 * One dependency install at a time per project. Two concurrent installs in the same tree (the preview
 * bootstrap and an agent's `qaaq-bg run -- npm install`) corrupt `node_modules` (ETXTBSY on native
 * binaries, ENOTEMPTY rmdir, a tree left without `.bin`).
 *
 * The lock is a directory created atomically with `mkdir` by the shell that runs the install, so it is
 * written by whichever uid and container actually installs (tenant uid, task sandbox user) and can be read
 * by anyone with `stat`/`read` — no cross-uid `/proc/<pid>/cwd` access is needed:
 * - location: `<git dir>/qaap-install.lock` of the repository or task worktree containing the install cwd
 *   (never tracked, never wiped by `npm ci`, bound at the identical path inside a task sandbox, one lock
 *   for a workspace root and its members which share the hoisted tree); `<cwd>/.qaap-install.lock` outside git.
 * - owner file: `<pid> <host id> <holder>`; host id = `uname -n` + `/proc/self/ns/pid`, so a pid is
 *   only checked on the host and pid namespace where it means something.
 * - liveness: the holder touches the owner file every {@link QAAP_INSTALL_LOCK_HEARTBEAT_SECONDS}s and removes
 *   the lock on exit; a lock not refreshed for {@link QAAP_INSTALL_LOCK_STALE_MINUTES} min, or whose pid is gone
 *   on this host, is stale and ignored.
 * DOM-free and IO-free: the shell text runs on the install host; the Node reader is in qaap-cloud-workspace.
 */

export const QAAP_INSTALL_LOCK_NAME = 'qaap-install.lock';
/** Lock directory used when the install cwd is not inside a git repository. */
export const QAAP_INSTALL_LOCK_FALLBACK_NAME = '.qaap-install.lock';
export const QAAP_INSTALL_LOCK_OWNER_FILE = 'owner';
export const QAAP_INSTALL_LOCK_HEARTBEAT_SECONDS = 15;
export const QAAP_INSTALL_LOCK_STALE_MINUTES = 2;
/** Exit code of an install refused because another one runs (EX_TEMPFAIL). */
export const QAAP_INSTALL_LOCK_BUSY_EXIT_CODE = 75;

/** Who holds the lock, as written in the owner file. */
export type QaapInstallLockHolder = 'bootstrap' | 'qaaq-bg';

/** The message an agent gets when its install is refused. */
export function formatQaapInstallBusyMessage(holder: string | undefined): string {
    const who = holder === 'bootstrap'
        ? 'Qaap is already installing dependencies in this project (bootstrap).'
        : holder === 'qaaq-bg'
            ? 'Another dependency install (a qaaq-bg job) is already running in this project.'
            : 'Another dependency install is already running in this project.';
    return `${who} Wait for it to finish; you will see node_modules/.bin when it is done — do not start another install.`;
}

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
/** Subcommands that write the project's `node_modules`. */
const INSTALL_SUBCOMMANDS = new Set(['install', 'i', 'ci', 'clean-install', 'add', 'update', 'upgrade', 'uninstall', 'remove', 'rm']);
/** Wrappers skipped before the package manager. */
const COMMAND_PREFIXES = new Set(['env', 'sudo', 'command', 'exec', 'time', 'nice', 'nohup', 'corepack']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Whether a shell command runs a project dependency install (`npm|pnpm|yarn|bun install|i|ci|add|…`, or a
 * bare `yarn`) in any of its `&&` / `||` / `;` / `|` segments. Global installs (`-g`, `--global`) do not
 * touch the project tree and are not counted.
 */
export function isQaapDependencyInstallCommand(command: string): boolean {
    for (const segment of command.split(/&&|\|\||[;|&\n()]/)) {
        const tokens = segment.trim().split(/\s+/).filter(Boolean).map(token => token.replace(/^['"]|['"]$/g, ''));
        let index = 0;
        while (index < tokens.length && (ENV_ASSIGNMENT.test(tokens[index]) || COMMAND_PREFIXES.has(tokens[index]))) {
            index++;
        }
        const pm = tokens[index]?.replace(/^.*\//, '');
        if (!pm || !PACKAGE_MANAGERS.has(pm)) {
            continue;
        }
        const rest = tokens.slice(index + 1);
        if (rest.some(token => token === '-g' || token === '--global' || token === '--location=global')) {
            continue;
        }
        const sub = rest.find(token => !token.startsWith('-'));
        if (sub === undefined ? pm === 'yarn' : INSTALL_SUBCOMMANDS.has(sub)) {
            return true;
        }
    }
    return false;
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/g, '\'"\'"\'')}'`;
}

/**
 * Wraps `command` (POSIX sh / bash) so it runs only while holding the project's install lock.
 * - `wait` (bootstrap): waits for the other install; when it ended and `node_modules/.bin` now exists,
 *   the install is skipped (exit 0) instead of redoing — and with `npm ci`, wiping — what it just installed.
 * - `refuse` (agent job): exits {@link QAAP_INSTALL_LOCK_BUSY_EXIT_CODE} with {@link formatQaapInstallBusyMessage}.
 * When the lock cannot be created at all (read-only git dir) the install runs unlocked rather than never.
 * The result is a single brace group, valid after `cd … &&`, ending the shell with the command's status.
 */
export function guardQaapInstallCommand(command: string, mode: 'wait' | 'refuse', holder: QaapInstallLockHolder): string {
    const busyCase = (['bootstrap', 'qaaq-bg'] as const).map(who => `${who}) echo ${shellQuote(`[qaap] ${formatQaapInstallBusyMessage(who)}`)} >&2 ;;`).join(' ')
        + ` *) echo ${shellQuote(`[qaap] ${formatQaapInstallBusyMessage(undefined)}`)} >&2 ;;`;
    const owner = `"$__qaap_l/${QAAP_INSTALL_LOCK_OWNER_FILE}"`;
    return [
        '{ __qaap_l=; __qaap_d="$(pwd -P)"',
        // Find the git dir of the enclosing repository or worktree (`.git` directory or `gitdir:` file).
        'while :; do',
        `if [ -d "$__qaap_d/.git" ]; then __qaap_l="$__qaap_d/.git/${QAAP_INSTALL_LOCK_NAME}"; break; fi`,
        'if [ -f "$__qaap_d/.git" ]; then __qaap_g="$(sed -n \'s/^gitdir: *//p\' "$__qaap_d/.git" | head -n 1)"; '
        + 'case "$__qaap_g" in /*) ;; ?*) __qaap_g="$__qaap_d/$__qaap_g" ;; esac; '
        + `if [ -n "$__qaap_g" ] && [ -d "$__qaap_g" ]; then __qaap_l="$__qaap_g/${QAAP_INSTALL_LOCK_NAME}"; fi; break; fi`,
        'if [ "$__qaap_d" = / ] || [ -z "$__qaap_d" ]; then break; fi; __qaap_d="$(dirname "$__qaap_d")"',
        'done',
        `[ -n "$__qaap_l" ] || __qaap_l="$(pwd -P)/${QAAP_INSTALL_LOCK_FALLBACK_NAME}"`,
        '__qaap_id="$(uname -n 2>/dev/null)/$(readlink /proc/self/ns/pid 2>/dev/null)"; __qaap_waited=',
        'while ! mkdir "$__qaap_l" 2>/dev/null; do',
        'if [ ! -d "$__qaap_l" ]; then echo "[qaap] could not create the install lock $__qaap_l; installing without it" >&2; __qaap_l=; break; fi',
        `__qaap_pid=; __qaap_host=; __qaap_who=; read -r __qaap_pid __qaap_host __qaap_who < ${owner} 2>/dev/null; `
        + `__qaap_fresh="$(find "$__qaap_l" -maxdepth 1 -mmin -${QAAP_INSTALL_LOCK_STALE_MINUTES} 2>/dev/null | head -n 1)"`,
        // Stale: not refreshed lately, or its holder's pid is gone on this host (EPERM from another uid still counts as alive).
        'if [ -z "$__qaap_fresh" ] || { [ -n "$__qaap_pid" ] && [ "$__qaap_host" = "$__qaap_id" ] '
        + '&& ! kill -0 "$__qaap_pid" 2>/dev/null && [ ! -d "/proc/$__qaap_pid" ]; }; then rm -rf "$__qaap_l" 2>/dev/null; '
        // A stale lock another uid created may not be removable: never spin on it, install without the lock.
        + 'if [ -d "$__qaap_l" ]; then echo "[qaap] could not remove the stale install lock $__qaap_l; installing without it" >&2; __qaap_l=; break; fi; '
        + 'continue; fi',
        mode === 'refuse'
            ? `case "$__qaap_who" in ${busyCase} esac; exit ${QAAP_INSTALL_LOCK_BUSY_EXIT_CODE}`
            : '[ -n "$__qaap_waited" ] || echo "[qaap] Waiting for another dependency install in this project ($__qaap_who) to finish..."; '
            + '__qaap_waited=1; sleep 3',
        'done',
        mode === 'wait'
            ? 'if [ -n "$__qaap_waited" ] && [ -d node_modules/.bin ]; then [ -z "$__qaap_l" ] || rm -rf "$__qaap_l"; '
            + 'echo "[qaap] The other install finished; dependencies are in place."; exit 0; fi'
            : ':',
        'if [ -n "$__qaap_l" ]; then '
        + `echo "$$ $__qaap_id ${holder}" > ${owner}; `
        + 'trap \'kill "$__qaap_hb" 2>/dev/null; rm -rf "$__qaap_l"\' EXIT; trap \'exit 129\' HUP; trap \'exit 130\' INT; trap \'exit 143\' TERM; '
        + `( while kill -0 $$ 2>/dev/null; do sleep ${QAAP_INSTALL_LOCK_HEARTBEAT_SECONDS}; touch ${owner} 2>/dev/null || break; done ) `
        + '</dev/null >/dev/null 2>&1 & __qaap_hb=$!; fi',
        command,
        // Never let the install be the shell's last command: a shell that execs it would skip the EXIT trap.
        '__qaap_rc=$?; exit "$__qaap_rc"',
        '}',
    ].join('\n');
}
