#!/bin/sh
# *****************************************************************************
# Copyright (C) 2026 Theia contributors and Qaap product fork.
# SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
# *****************************************************************************
#
# `git` for the plugin host of a per-tenant backend, installed root-owned as /opt/qaap/plugin-host-bin/git and put
# first on the plugin host's PATH by QaapTenantPluginHostEnvironment.
#
# The plugin host runs as the backend (container root). Repository config, hooks and attributes are writable by the
# agent uid, and git runs what they name (core.fsmonitor on `git status`, filter and textconv drivers, hooks), so git
# started by an extension (vscode.git) would run agent-chosen programs as the backend. This wrapper runs the real git
# as the agent uid instead: whatever the repository makes git run then has the agent's rights, which it already has.
# It refuses to run when the agent uid is unknown or root, rather than run git as the backend.
#
# The askpass and editor helpers of vscode.git talk to a socket that only root can connect to, so a credential prompt
# fails instead of reaching the IDE (doc/qaap-github-token-boundary.md).

uid="${QAAP_AGENT_UID:-}"
gid="${QAAP_AGENT_GID:-$uid}"

refuse() {
    echo "qaap: refusing to run git as the tenant backend: $1" >&2
    exit 128
}

case "$uid" in
    '' | *[!0-9]* | 0*) refuse 'QAAP_AGENT_UID is not a non-root uid' ;;
esac
case "$gid" in
    '' | *[!0-9]* | 0*) refuse 'QAAP_AGENT_GID is not a non-root gid' ;;
esac

setpriv=/usr/bin/setpriv
git=/usr/local/bin/git
if [ ! -x "$git" ]; then
    git=/usr/bin/git
fi
[ -x "$setpriv" ] || refuse "$setpriv is missing"
[ -x "$git" ] || refuse 'no git executable'

# A push to a remote needs a GitHub credential, and the IDE never has one (doc/qaap-github-token-boundary.md). Say so
# here, instead of letting vscode.git turn the failure into its generic authentication dialog. Global options come
# before the subcommand: `-c` and `-C` take a value, any other option stands alone.
is_remote_push() {
    while [ $# -gt 0 ]; do
        case "$1" in
            -c | -C) [ $# -ge 2 ] || return 1; shift 2 ;;
            -*) shift ;;
            *) break ;;
        esac
    done
    [ "${1:-}" = push ] || return 1
    shift
    for destination do
        case "$destination" in
            /* | ./* | ../* | file://*) return 1 ;;
        esac
    done
    return 0
}

if is_remote_push "$@"; then
    echo 'qaap: pushing from the IDE is not available on Qaaq: your GitHub token never reaches the IDE or terminals. Use "Push & create PR" in the Work Hub to push this branch (agents: qaaq-git push).' >&2
    exit 128
fi

# Defense in depth: the plugin host env is already stripped of these.
unset QAAP_TENANT_BACKEND_SECRET QAAP_SECRETS_KEYS QAAP_GITHUB_CLIENT_SECRET QAAP_VAPID_PRIVATE_KEY QAAP_VAPID_SUBJECT
GIT_TERMINAL_PROMPT=0
export GIT_TERMINAL_PROMPT

# safe.directory: the agent may not own a repository the backend cloned. It controls that repository's config anyway.
exec "$setpriv" --reuid "$uid" --regid "$gid" --clear-groups -- "$git" -c 'safe.directory=*' "$@"
