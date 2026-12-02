// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type {
    QaapUserMcpAttachMode,
    QaapUserMcpPolicy,
    QaapUserMcpServerInput,
    QaapUserMcpServerPatch,
} from '@theia/qaap-shared-core/lib/common/qaap-user-mcp-protocol';
import { QaapUserMcpRegistryError } from './qaap-user-mcp-registry';

const MAX_HEADERS = 16;

/**
 * Parses the JSON bodies of the gateway's create and update routes. A body comes from a browser and is never
 * trusted: unknown fields are dropped (so a request cannot set `owner`, `transport` or `oauth` settings the UI
 * does not offer), every field is type-checked here and checked again by the registry. Failures are
 * `invalid-input`: the endpoint answers them with one localized message and never echoes what was sent.
 */
export namespace QaapUserMcpRequests {

    export function create(body: unknown): Omit<QaapUserMcpServerInput, 'alias'> {
        const fields = record(body);
        const name = text(fields.name);
        const url = text(fields.url);
        if (!name || !url) {
            throw invalid();
        }
        return {
            name,
            target: url,
            headers: fields.headers === undefined ? undefined : headers(fields.headers),
            // OAuth discovery is all the UI offers: the server's own metadata decides the rest.
            oauth: fields.oauth === true ? {} : undefined,
            policy: fields.policy === undefined ? undefined : policy(fields.policy),
            attachMode: fields.attachMode === undefined ? undefined : attachMode(fields.attachMode),
        };
    }

    export function update(body: unknown): QaapUserMcpServerPatch {
        const fields = record(body);
        const patch: { -readonly [K in keyof QaapUserMcpServerPatch]: QaapUserMcpServerPatch[K] } = {};
        if (fields.name !== undefined) {
            patch.name = text(fields.name) ?? fail();
        }
        if (fields.policy !== undefined) {
            patch.policy = policy(fields.policy);
        }
        if (fields.attachMode !== undefined) {
            patch.attachMode = attachMode(fields.attachMode);
        }
        if (fields.enabled !== undefined) {
            if (typeof fields.enabled !== 'boolean') {
                throw invalid();
            }
            patch.enabled = fields.enabled;
        }
        if (fields.headers !== undefined) {
            patch.headers = headers(fields.headers);
        }
        if (Object.keys(patch).length === 0) {
            throw invalid();
        }
        return patch;
    }

    function record(value: unknown): Record<string, unknown> {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw invalid();
        }
        return value as Record<string, unknown>;
    }

    function text(value: unknown): string | undefined {
        return typeof value === 'string' && value.trim() ? value.trim() : undefined;
    }

    function headers(value: unknown): Record<string, string> {
        const entries = Object.entries(record(value));
        if (entries.length > MAX_HEADERS || entries.some(([, header]) => typeof header !== 'string')) {
            throw invalid();
        }
        return Object.fromEntries(entries) as Record<string, string>;
    }

    function policy(value: unknown): QaapUserMcpPolicy {
        return value === 'ask' || value === 'allow' ? value : fail();
    }

    function attachMode(value: unknown): QaapUserMcpAttachMode {
        return value === 'conversation' || value === 'always' ? value : fail();
    }

    function fail(): never {
        throw invalid();
    }

    function invalid(): QaapUserMcpRegistryError {
        return new QaapUserMcpRegistryError('invalid-input', 'The request body is not valid');
    }
}
