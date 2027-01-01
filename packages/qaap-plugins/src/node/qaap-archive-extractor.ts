// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import {
    ArchiveEntry, ArchiveExtractor, ArchiveFile, ArchiveOptions, ArchiveReadOptions,
} from '@theia/filesystem/lib/node/archive/archive-extractor';
import { injectable } from '@theia/core/shared/inversify';
import { extractArchive } from '@theia/qaap-archive/lib/node/safe-archive-extractor';
import * as path from 'path';

/**
 * Qaap's implementation of Theia's archive service. Keep the 1.78 service contract while applying Qaap's
 * resource limits and archive validation to every caller that receives ArchiveExtractor through DI.
 */
@injectable()
export class QaapArchiveExtractor implements ArchiveExtractor {

    /** The separator of native paths. Theia's contract uses `/` for entry paths on every platform. */
    protected readonly nativeSeparator: string = path.sep;

    async extract(source: string | Uint8Array, destination: string, options: ArchiveOptions = {}): Promise<ArchiveEntry[]> {
        const entries = await extractArchive(this.toArchiveInput(source), destination, {
            archive: options.format,
            filter: entry => entry.type === 'directory' || entry.type === 'file',
        });
        return entries.map(entry => ({
            path: this.toContractPath(entry.path),
            type: entry.type as 'directory' | 'file',
            mode: entry.mode,
        }));
    }

    async readFiles(source: string | Uint8Array, options: ArchiveReadOptions = {}): Promise<ArchiveFile[]> {
        const files = await extractArchive(this.toArchiveInput(source), undefined, {
            archive: options.format,
            filter: entry => entry.type === 'file' && (!options.filter || options.filter(this.toContractPath(entry.path))),
        });
        return files
            .filter(entry => entry.type === 'file')
            .map(entry => ({ path: this.toContractPath(entry.path), type: 'file', mode: entry.mode, data: entry.data }));
    }

    protected toArchiveInput(source: string | Uint8Array): string | Buffer {
        return typeof source === 'string' ? source : Buffer.from(source);
    }

    /**
     * Converts a native entry path to the `/`-separated path of Theia's contract. Only a native `\` separator is
     * converted: on POSIX a backslash is a legal file name character and is kept as it is.
     */
    protected toContractPath(nativePath: string): string {
        return this.nativeSeparator === '\\' ? nativePath.replaceAll('\\', '/') : nativePath;
    }
}
