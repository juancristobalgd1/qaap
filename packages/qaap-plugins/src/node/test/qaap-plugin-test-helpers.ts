// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import * as tarStream from 'tar-stream';
import { gzip } from 'zlib';
import { promisify } from 'util';
import { QaapPluginError } from '../../common/qaap-plugin-types';
import { QaapPluginGithubClient } from '../qaap-plugin-github';
import { QaapPluginGithubTokenResolver } from '../qaap-plugin-github-token';

const gzipAsync = promisify(gzip);

export interface TarFixtureEntry {
    readonly name: string;
    readonly content?: string;
    readonly type?: 'file' | 'directory' | 'symlink';
    readonly linkname?: string;
}

/** A gzipped tarball with the given entries, the way a GitHub `tar.gz` archive is shaped. */
export async function makeTarball(entries: ReadonlyArray<TarFixtureEntry>): Promise<Buffer> {
    const pack = tarStream.pack();
    const chunks: Buffer[] = [];
    pack.on('data', (chunk: Buffer) => chunks.push(chunk));
    const done = new Promise<void>((resolve, reject) => {
        pack.on('end', () => resolve());
        pack.on('error', reject);
    });
    for (const entry of entries) {
        if (entry.type === 'directory') {
            pack.entry({ name: entry.name, type: 'directory' });
        } else if (entry.type === 'symlink') {
            pack.entry({ name: entry.name, type: 'symlink', linkname: entry.linkname ?? '/etc' });
        } else {
            pack.entry({ name: entry.name }, entry.content ?? '');
        }
    }
    pack.finalize();
    await done;
    return gzipAsync(Buffer.concat(chunks));
}

/** One fake repository: its commit, its files at that commit and its archive. */
export interface FakeRepository {
    sha: string;
    files: Record<string, string>;
    archive: Buffer;
}

/**
 * GitHub stand-in. Repositories are keyed by `owner/repo`; a commit is looked up by the repository's current `sha`.
 * Unknown repositories answer like GitHub does for a missing one.
 */
export class FakeQaapPluginGithubClient extends QaapPluginGithubClient {

    readonly repositories = new Map<string, FakeRepository>();
    /** Commits other than a repository's default one, by `owner/repo#sha`. */
    readonly commits = new Map<string, FakeRepository>();
    /** Commit of a ref other than the default branch, by `owner/repo#ref`. */
    readonly refs = new Map<string, string>();
    readonly tokensSeen: Array<string | undefined> = [];

    override async resolveCommit(repo: string, ref: string | undefined, token: string | undefined): Promise<string> {
        this.tokensSeen.push(token);
        const pinned = ref === undefined ? undefined : this.refs.get(`${repo}#${ref}`);
        return pinned ?? this.require(repo).sha;
    }

    override async readFile(repo: string, sha: string, filePath: string): Promise<string | undefined> {
        const repository = this.snapshot(repo, sha);
        return repository && sha === repository.sha ? repository.files[filePath] : undefined;
    }

    override async downloadArchive(repo: string, sha: string): Promise<Buffer> {
        const repository = this.snapshot(repo, sha);
        if (!repository || sha !== repository.sha) {
            throw new QaapPluginError('fetch-failed', 'Unknown commit.');
        }
        return repository.archive;
    }

    protected snapshot(repo: string, sha: string): FakeRepository | undefined {
        return this.commits.get(`${repo}#${sha}`) ?? this.require(repo);
    }

    protected require(repo: string): FakeRepository {
        const repository = this.repositories.get(repo);
        if (!repository) {
            throw new QaapPluginError('fetch-failed', `GitHub has no repository ${repo}.`);
        }
        return repository;
    }
}

/** Token resolver that never finds a token (anonymous access in tests). */
export class FakeQaapPluginTokenResolver extends QaapPluginGithubTokenResolver {
    override resolve(): string | undefined {
        return undefined;
    }
}

/** A `SKILL.md` with frontmatter that passes the skill validation for directory `name`. */
export function skillFile(name: string, description: string): string {
    return `---\nname: ${name}\ndescription: ${description}\n---\n\nBody of ${name}.\n`;
}
