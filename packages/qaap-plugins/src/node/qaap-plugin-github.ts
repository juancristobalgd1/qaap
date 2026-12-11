// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import { fetchGithubRepositoryRequest } from '@theia/qaap-shared-core/lib/node/qaap-github-api';
import { QaapPluginError } from '../common/qaap-plugin-types';

/** Metadata calls (commit lookup, file contents) stay within this budget. */
export const QAAP_PLUGIN_METADATA_TIMEOUT_MS = 15_000;
/** A tarball download may take this long, end to end. */
export const QAAP_PLUGIN_DOWNLOAD_TIMEOUT_MS = 60_000;
/** Largest tarball accepted, compressed. */
export const QAAP_PLUGIN_MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
/** Largest file read through the contents API (a marketplace catalog is far smaller). */
const MAX_CONTENTS_BYTES = 2 * 1024 * 1024;

const API_HOST = 'https://api.github.com';
const CODELOAD_HOST = 'https://codeload.github.com';
const USER_AGENT = 'qaap-plugins';

/**
 * Talks to GitHub for plugin marketplaces and plugin downloads. Only two hosts are ever contacted:
 * `api.github.com` (commit lookup, file contents) and `codeload.github.com` (tarballs). The owner's token,
 * when there is one, is sent to those two hosts and nowhere else; it is never stored or logged here.
 * Everything is pinned by commit: a ref is resolved once to a SHA, and every later read uses that SHA.
 */
@injectable()
export class QaapPluginGithubClient {

    /** Resolves `ref` (default: the default branch) of `repo` to a 40-character commit SHA. */
    async resolveCommit(repo: string, ref: string | undefined, token: string | undefined): Promise<string> {
        const response = await this.request(
            `${API_HOST}/repos/${repoPath(repo)}/commits/${encodeRefPath(ref ?? 'HEAD')}`,
            token,
            QAAP_PLUGIN_METADATA_TIMEOUT_MS,
            'application/vnd.github+json',
        );
        if (response.status === 404) {
            throw new QaapPluginError('fetch-failed', `GitHub has no repository or ref ${repo}${ref ? `@${ref}` : ''}.`);
        }
        this.assertOk(response, 'resolve the commit');
        const body = await response.json() as { sha?: unknown };
        if (typeof body.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(body.sha)) {
            throw new QaapPluginError('fetch-failed', 'GitHub returned no commit for the reference.');
        }
        return body.sha.toLowerCase();
    }

    /** The text of one file at a commit, or `undefined` when the file does not exist there. */
    async readFile(repo: string, sha: string, filePath: string, token: string | undefined): Promise<string | undefined> {
        const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
        const response = await this.request(
            `${API_HOST}/repos/${repoPath(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(sha)}`,
            token,
            QAAP_PLUGIN_METADATA_TIMEOUT_MS,
            'application/vnd.github+json',
        );
        if (response.status === 404) {
            return undefined;
        }
        this.assertOk(response, 'read a file');
        const body = await response.json() as { type?: unknown; encoding?: unknown; content?: unknown; size?: unknown };
        if (body.type !== 'file' || body.encoding !== 'base64' || typeof body.content !== 'string') {
            throw new QaapPluginError('fetch-failed', `${filePath} is not a file in ${repo}.`);
        }
        if (typeof body.size === 'number' && body.size > MAX_CONTENTS_BYTES) {
            throw new QaapPluginError('limit-exceeded', `${filePath} is larger than ${MAX_CONTENTS_BYTES} bytes.`);
        }
        return Buffer.from(body.content, 'base64').toString('utf8');
    }

    /**
     * The gzipped tarball of `repo` at `sha`. The download is capped at {@link QAAP_PLUGIN_MAX_DOWNLOAD_BYTES}
     * while it streams, so an oversized archive is cut off instead of buffered whole.
     */
    async downloadArchive(repo: string, sha: string, token: string | undefined): Promise<Buffer> {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), QAAP_PLUGIN_DOWNLOAD_TIMEOUT_MS);
        try {
            const response = await fetch(`${CODELOAD_HOST}/${repoPath(repo)}/tar.gz/${encodeURIComponent(sha)}`, {
                headers: this.headers(token, 'application/gzip'),
                redirect: 'follow',
                signal: controller.signal,
            });
            this.assertOk(response, 'download the plugin');
            const declared = Number(response.headers.get('content-length') ?? '0');
            if (declared > QAAP_PLUGIN_MAX_DOWNLOAD_BYTES) {
                throw new QaapPluginError('limit-exceeded', 'The plugin download is larger than 25 MB.');
            }
            return await readCapped(response, QAAP_PLUGIN_MAX_DOWNLOAD_BYTES);
        } catch (error) {
            if (error instanceof QaapPluginError) {
                throw error;
            }
            if (controller.signal.aborted) {
                throw new QaapPluginError('fetch-failed', 'The plugin download timed out.');
            }
            throw new QaapPluginError('fetch-failed', 'The plugin download failed.');
        } finally {
            clearTimeout(timeout);
        }
    }

    protected async request(url: string, token: string | undefined, timeoutMs: number, accept: string): Promise<Response> {
        try {
            return await fetchGithubRepositoryRequest(url, { headers: this.headers(token, accept) }, timeoutMs);
        } catch {
            throw new QaapPluginError('fetch-failed', 'GitHub could not be reached.');
        }
    }

    protected headers(token: string | undefined, accept: string): Record<string, string> {
        const headers: Record<string, string> = {
            'Accept': accept,
            'User-Agent': USER_AGENT,
            'X-GitHub-Api-Version': '2022-11-28',
        };
        if (token) {
            headers.Authorization = `Bearer ${token}`;
        }
        return headers;
    }

    protected assertOk(response: Response, action: string): void {
        if (!response.ok) {
            throw new QaapPluginError('fetch-failed', `GitHub refused to ${action} (HTTP ${response.status}).`);
        }
    }
}

function repoPath(repo: string): string {
    const [owner, name] = repo.split('/');
    return `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function encodeRefPath(ref: string): string {
    return ref.split('/').map(encodeURIComponent).join('/');
}

async function readCapped(response: Response, limit: number): Promise<Buffer> {
    if (!response.body) {
        return Buffer.alloc(0);
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        total += value.byteLength;
        if (total > limit) {
            await reader.cancel();
            throw new QaapPluginError('limit-exceeded', 'The plugin download is larger than 25 MB.');
        }
        chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
}
