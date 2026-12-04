// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { ApplicationPackage } from '@theia/core/shared/@theia/application-package';
import { inject, injectable } from '@theia/core/shared/inversify';
import { RemoteCopyContribution, RemoteCopyRegistry } from '@theia/core/lib/node/remote/remote-copy-contribution';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import * as zlib from 'zlib';
import { QaapRemoteCopyRegistry } from './qaap-remote-copy-registry';

/** What gets precompressed and how. */
export namespace QaapRemoteFrontendCompressionPolicy {
    /** The frontend folder of the application, relative to its directory (also its path inside the remote application directory). */
    export const FRONTEND_DIRECTORY = 'lib/frontend';
    /** Only scripts and style sheets: the files `QaapBrotliStaticContribution` serves a `.br` companion for. */
    export const COMPRESSIBLE = /\.(js|css)$/;
    /** Smaller files are not worth a companion (and their round trip costs more than they save). */
    export const MIN_BYTES = 8 * 1024;
    /**
     * Brotli quality 9: on the 60 MB `bundle.js` it takes 2.5 s and yields 7.8 MB (quality 11: 58 s for 6.8 MB), so a
     * connection never waits for it; the result is cached per file version anyway.
     */
    export const QUALITY = 9;
    export const CACHE_FOLDER = 'qaap-remote-brotli';
}

/**
 * Adds a Brotli companion (`bundle.js.br`, `bundle.css.br`, …) for every script and style sheet of `lib/frontend` to
 * what is uploaded to the SSH server. The remote window downloads its interface (60 MB of script, 4.7 MB of CSS) from the
 * remote backend through the SSH tunnel; the Electron build ships no `.br`/`.gz` companions (only the browser build's
 * `copy-frontend-static` writes them), so every byte crossed the tunnel uncompressed. The remote backend runs the same
 * `QaapBrotliStaticContribution` as every Qaap backend, which serves `<file>.br` with `Content-Encoding: br` to a client
 * that accepts it, so shipping the companions is all the remote needs (no change on the server side, and none for the
 * hosted qaaq.dev, which has its own build step).
 *
 * The companions are computed here, once per version of each file, and kept in the temporary folder: a second
 * connection (or a second server) with the same build compresses nothing.
 */
@injectable()
export class QaapRemoteFrontendCompression implements RemoteCopyContribution {

    @inject(ApplicationPackage)
    protected readonly applicationPackage: ApplicationPackage;

    /** Where the companions are cached; overridable for specs. */
    /**
     * The user's own cache (`$XDG_CACHE_HOME`, else `~/.cache`), never the shared temp folder: on Linux `/tmp` is shared, and
     * another local user could plant a `.br` there that would be uploaded and served as the SSH window's frontend.
     */
    protected getCacheDirectory(): string {
        const cacheHome = process.env.XDG_CACHE_HOME?.trim() && path.isAbsolute(process.env.XDG_CACHE_HOME.trim())
            ? process.env.XDG_CACHE_HOME.trim()
            : path.join(os.homedir(), '.cache');
        return path.join(cacheHome, QaapRemoteFrontendCompressionPolicy.CACHE_FOLDER);
    }

    /** Creates the cache folder private to this user (0700) and refuses one that is a link, another user's, or open to others. */
    protected async ensurePrivateCacheDirectory(directory: string): Promise<void> {
        await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
        const stat = await fs.promises.lstat(directory);
        if (!stat.isDirectory()) {
            throw new Error(`The Brotli cache ${directory} is not a folder.`);
        }
        if (process.platform === 'win32') {
            return;
        }
        if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
            throw new Error(`The Brotli cache ${directory} belongs to another user.`);
        }
        if ((stat.mode & 0o077) !== 0) {
            await fs.promises.chmod(directory, 0o700);
        }
    }

    /** A cached companion is used only when it is this user's regular file and nobody else could have written it. */
    protected async isTrustedCacheEntry(file: string): Promise<boolean> {
        let stat: fs.Stats;
        try {
            stat = await fs.promises.lstat(file);
        } catch {
            return false;
        }
        if (!stat.isFile()) {
            return false;
        }
        if (process.platform === 'win32') {
            return true;
        }
        return (typeof process.getuid !== 'function' || stat.uid === process.getuid()) && (stat.mode & 0o022) === 0;
    }

    async copy(registry: RemoteCopyRegistry): Promise<void> {
        if (!(registry instanceof QaapRemoteCopyRegistry)) {
            throw new Error('The remote copy registry is not the Qaap one; QaapRemoteCopyRegistry must be bound for RemoteCopyRegistryImpl.');
        }
        const frontend = path.join(this.applicationPackage.projectPath, QaapRemoteFrontendCompressionPolicy.FRONTEND_DIRECTORY);
        const sources = await this.collectCompressible(frontend);
        for (const source of sources) {
            let companion: string;
            try {
                companion = await this.compressCached(source);
            } catch (error) {
                // The raw file is uploaded anyway; the window just downloads it uncompressed.
                console.warn(`[qaap-remote] could not precompress ${source}:`, error);
                continue;
            }
            const relative = path.relative(frontend, source).split(path.sep).join('/');
            registry.addFile(companion, `${QaapRemoteFrontendCompressionPolicy.FRONTEND_DIRECTORY}/${relative}.br`);
        }
    }

    /** Scripts and style sheets below `directory` that have no companion yet, sorted. */
    async collectCompressible(directory: string): Promise<string[]> {
        const found: string[] = [];
        const walk = async (current: string): Promise<void> => {
            let entries: fs.Dirent[];
            try {
                entries = await fs.promises.readdir(current, { withFileTypes: true });
            } catch {
                return;
            }
            const names = new Set(entries.map(entry => entry.name));
            for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
                const full = path.join(current, entry.name);
                if (entry.isDirectory()) {
                    await walk(full);
                } else if (entry.isFile() && QaapRemoteFrontendCompressionPolicy.COMPRESSIBLE.test(entry.name) && !names.has(`${entry.name}.br`)) {
                    const { size } = await fs.promises.stat(full);
                    if (size >= QaapRemoteFrontendCompressionPolicy.MIN_BYTES) {
                        found.push(full);
                    }
                }
            }
        };
        await walk(directory);
        return found;
    }

    /** The `.br` of `source` in the cache, computed when this version of the file has none. */
    async compressCached(source: string): Promise<string> {
        const stat = await fs.promises.stat(source);
        const key = crypto.createHash('sha256').update(`${source}:${stat.size}:${stat.mtimeMs}:${QaapRemoteFrontendCompressionPolicy.QUALITY}`).digest('hex').slice(0, 24);
        const cacheDirectory = this.getCacheDirectory();
        await this.ensurePrivateCacheDirectory(cacheDirectory);
        const cached = path.join(cacheDirectory, `${key}${path.extname(source)}.br`);
        if (await this.isTrustedCacheEntry(cached)) {
            return cached;
        }
        // Absent, or not trusted (a link, another user's, writable by others): compressed again and replaced by the rename.
        // Written beside the final name and renamed, so an interrupted run never leaves a short file that looks cached.
        const partial = `${cached}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.partial`;
        try {
            await pipeline(
                fs.createReadStream(source),
                zlib.createBrotliCompress({
                    params: {
                        [zlib.constants.BROTLI_PARAM_QUALITY]: QaapRemoteFrontendCompressionPolicy.QUALITY,
                        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: stat.size,
                        [zlib.constants.BROTLI_PARAM_LGWIN]: 24
                    }
                }),
                fs.createWriteStream(partial, { mode: 0o600 })
            );
            await fs.promises.rename(partial, cached);
        } catch (error) {
            await fs.promises.rm(partial, { force: true });
            throw error;
        }
        return cached;
    }
}
