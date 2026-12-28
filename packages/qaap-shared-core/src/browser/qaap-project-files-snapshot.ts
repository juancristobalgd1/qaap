// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import URI from '@theia/core/lib/common/uri';
import type { FileService } from '@theia/filesystem/lib/browser/file-service';
import type { FileStat } from '@theia/filesystem/lib/common/files';

interface FolderNames {
    readonly exact: ReadonlySet<string>;
    readonly lowerCase: ReadonlySet<string>;
}

/**
 * The files of one project as seen by one detection. Every question is a round trip to the backend, so each is asked
 * once, and `exists` is answered from the folder listing when there is one. Never kept: the next detection starts empty.
 */
export class QaapProjectFilesSnapshot {

    protected readonly existing = new Map<string, Promise<boolean>>();
    protected readonly contents = new Map<string, ReturnType<FileService['read']>>();
    protected readonly folders = new Map<string, Promise<FileStat>>();
    protected readonly names = new Map<string, Promise<FolderNames | undefined>>();

    constructor(
        protected readonly files: Pick<FileService, 'exists' | 'read' | 'resolve'>,
        protected readonly rootUri: URI,
    ) { }

    /** Starts listing the root, and asks for `uris` directly instead of waiting for that listing. */
    start(uris: readonly URI[]): void {
        this.resolve(this.rootUri).catch(() => undefined);
        for (const uri of uris) {
            const answer = this.files.exists(uri);
            answer.catch(() => undefined); // reported to whoever asks for it, if anyone does
            this.existing.set(uri.toString(), answer);
        }
    }

    exists(uri: URI): Promise<boolean> {
        return this.once(this.existing, uri, async () => await this.existsInListings(uri) ?? this.files.exists(uri));
    }

    read(uri: URI): ReturnType<FileService['read']> {
        return this.once(this.contents, uri, () => this.files.read(uri));
    }

    resolve(uri: URI): Promise<FileStat> {
        return this.once(this.folders, uri, () => this.files.resolve(uri));
    }

    protected once<T>(answers: Map<string, Promise<T>>, uri: URI, ask: () => Promise<T>): Promise<T> {
        const key = uri.toString();
        let answer = answers.get(key);
        if (!answer) {
            answer = ask();
            answers.set(key, answer);
        }
        return answer;
    }

    /** Whether the folders listed so far hold `uri`; `undefined` when they cannot tell. Lists nothing itself. */
    protected async existsInListings(uri: URI): Promise<boolean | undefined> {
        const segments = this.rootUri.relative(uri)?.toString().split('/').filter(Boolean) ?? [];
        let folder = this.rootUri;
        for (let index = 0; index < segments.length; index++) {
            const names = await this.listedNames(folder);
            if (!names) {
                return undefined;
            }
            const segment = segments[index];
            if (!names.exact.has(segment)) {
                // `Index.html` answers for `index.html` on a case-insensitive disk: only the disk knows.
                return names.lowerCase.has(segment.toLowerCase()) ? undefined : false;
            }
            folder = folder.resolve(segment);
        }
        return segments.length > 0 ? true : undefined;
    }

    protected listedNames(folder: URI): Promise<FolderNames | undefined> {
        const listing = this.folders.get(folder.toString());
        return listing ? this.once(this.names, folder, () => listing.then(stat => {
            const children = stat.children ?? [];
            // The file service also reports an unreadable folder as empty, although its files may be reachable.
            return children.length === 0 ? undefined : {
                exact: new Set(children.map(child => child.name)),
                lowerCase: new Set(children.map(child => child.name.toLowerCase())),
            };
        }, () => undefined)) : Promise.resolve(undefined);
    }
}
