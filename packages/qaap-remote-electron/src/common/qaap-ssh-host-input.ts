// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** The field of the "Other host" form a problem belongs to. */
export type QaapSshHostInputField = 'host' | 'user';

/** Why the "Other host" form cannot be submitted; the dialog turns each code into a localized message. */
export type QaapSshHostInputProblem =
    | 'host-required'
    | 'host-invalid'
    | 'port-invalid'
    | 'user-invalid'
    | 'user-conflict';

export interface QaapSshHostInputError {
    readonly ok: false;
    readonly field: QaapSshHostInputField;
    readonly problem: QaapSshHostInputProblem;
}

/** A host the form accepts. `user` is empty when neither the form nor the host text gave one (the SSH config may). */
export interface QaapSshHostInputValue {
    readonly ok: true;
    /** Host name, address or `~/.ssh/config` alias, without port or user; IPv6 keeps its brackets. */
    readonly host: string;
    readonly port?: number;
    readonly user?: string;
    /** `host` or `host:port`, the form the SSH connection takes. */
    readonly target: string;
}

const HOST_NAME = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?$/;
const IPV6 = /^\[[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*\]$/;
const PORT = /^\d{1,5}$/;
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;
const MAX_HOST_LENGTH = 253;
const MAX_USER_LENGTH = 128;

/**
 * Validates what the "Other host" form holds. The host text is `host`, `host:port`, `[ipv6]`, `[ipv6]:port` or
 * any of them prefixed with `user@`; the user field wins when the text carries no user, and a different user in
 * both places is a conflict instead of a guess.
 */
export function qaapParseSshHostInput(hostText: string, userText: string = ''): QaapSshHostInputValue | QaapSshHostInputError {
    const rawHost = hostText.trim();
    const formUser = userText.trim();
    if (!rawHost) {
        return { ok: false, field: 'host', problem: 'host-required' };
    }
    if (CONTROL_OR_SPACE.test(rawHost)) {
        return { ok: false, field: 'host', problem: 'host-invalid' };
    }
    let user: string | undefined = formUser || undefined;
    let rest = rawHost;
    const at = rawHost.lastIndexOf('@');
    if (at >= 0) {
        const typedUser = rawHost.substring(0, at);
        rest = rawHost.substring(at + 1);
        if (user && typedUser && user !== typedUser) {
            return { ok: false, field: 'user', problem: 'user-conflict' };
        }
        user = typedUser || user;
        if (!typedUser) {
            return { ok: false, field: 'host', problem: 'host-invalid' };
        }
    }
    if (user !== undefined && !qaapIsValidSshUser(user)) {
        return { ok: false, field: 'user', problem: 'user-invalid' };
    }
    let host: string;
    let portText: string | undefined;
    if (rest.startsWith('[')) {
        const close = rest.indexOf(']');
        if (close < 0) {
            return { ok: false, field: 'host', problem: 'host-invalid' };
        }
        host = rest.substring(0, close + 1);
        const after = rest.substring(close + 1);
        if (after) {
            if (!after.startsWith(':')) {
                return { ok: false, field: 'host', problem: 'host-invalid' };
            }
            portText = after.substring(1);
        }
        if (!IPV6.test(host)) {
            return { ok: false, field: 'host', problem: 'host-invalid' };
        }
    } else {
        const colon = rest.indexOf(':');
        host = colon < 0 ? rest : rest.substring(0, colon);
        portText = colon < 0 ? undefined : rest.substring(colon + 1);
        if (!host) {
            return { ok: false, field: 'host', problem: 'host-required' };
        }
        if (host.length > MAX_HOST_LENGTH || !HOST_NAME.test(host)) {
            return { ok: false, field: 'host', problem: 'host-invalid' };
        }
    }
    let port: number | undefined;
    if (portText !== undefined) {
        port = PORT.test(portText) ? parseInt(portText, 10) : NaN;
        if (!(port >= 1 && port <= 65535)) {
            return { ok: false, field: 'host', problem: 'port-invalid' };
        }
    }
    return { ok: true, host, port, user, target: port === undefined ? host : `${host}:${port}` };
}

/** A user name for `ssh user@host`: no whitespace, `@`, `:` or `/`, and not an option (`-oProxyCommand=…`). */
export function qaapIsValidSshUser(user: string): boolean {
    return user.length > 0
        && user.length <= MAX_USER_LENGTH
        && !user.startsWith('-')
        && !CONTROL_OR_SPACE.test(user)
        && !/[@:/]/.test(user);
}
