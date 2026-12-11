// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { QAAP_MARKETPLACE_MANIFEST_PATH } from '../common/qaap-plugin-manifest';
import { QaapPluginError } from '../common/qaap-plugin-types';
import { isWithinDirectory } from './qaap-plugin-paths';

/** Largest marketplace.json read from disk. */
export const QAAP_LOCAL_MARKETPLACE_MAX_BYTES = 2 * 1024 * 1024;
/** Same bounds as the tarball extraction of a GitHub plugin: a plugin is refused, not truncated. */
const MAX_FILES = 2000;
const MAX_UNPACKED_BYTES = 20 * 1024 * 1024;

/** One regular file of a local plugin, as collected by {@link collectLocalPluginFiles}. */
export interface QaapLocalPluginFile {
    /** POSIX path relative to the plugin directory. */
    readonly relative: string;
    readonly absolute: string;
    readonly size: number;
}

/**
 * The marketplace root of a path the owner typed: a directory that holds `.claude-plugin/marketplace.json`, or that
 * file itself. The result is canonical (symlinks resolved), so later containment checks compare real locations.
 */
export function resolveLocalMarketplaceRoot(input: string): string {
    if (!path.isAbsolute(input)) {
        throw new QaapPluginError('invalid-input', 'Enter an absolute path to a directory or marketplace.json file.');
    }
    let real: string;
    try {
        real = fs.realpathSync(input);
    } catch {
        throw new QaapPluginError('not-found', 'That directory or file does not exist.');
    }
    const stat = fs.statSync(real);
    if (stat.isFile()) {
        const manifestDir = path.dirname(real);
        if (path.basename(real) !== 'marketplace.json' || path.basename(manifestDir) !== '.claude-plugin') {
            throw new QaapPluginError('invalid-input', 'Choose a directory or a .claude-plugin/marketplace.json file.');
        }
        return path.dirname(manifestDir);
    }
    if (!stat.isDirectory()) {
        throw new QaapPluginError('invalid-input', 'Choose a directory or a .claude-plugin/marketplace.json file.');
    }
    if (!fs.existsSync(path.join(real, QAAP_MARKETPLACE_MANIFEST_PATH))) {
        throw new QaapPluginError('invalid-manifest', 'The directory has no .claude-plugin/marketplace.json.');
    }
    return real;
}

/** The text of a marketplace's manifest on disk. A symlinked or oversized manifest is refused. */
export function readLocalMarketplaceText(root: string): string {
    const file = path.join(root, QAAP_MARKETPLACE_MANIFEST_PATH);
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(file);
    } catch {
        throw new QaapPluginError('invalid-manifest', 'The directory has no .claude-plugin/marketplace.json.');
    }
    if (!stat.isFile() || stat.nlink > 1) {
        throw new QaapPluginError('invalid-manifest', 'The marketplace manifest must be a plain file.');
    }
    if (stat.size > QAAP_LOCAL_MARKETPLACE_MAX_BYTES) {
        throw new QaapPluginError('limit-exceeded', 'The marketplace manifest is larger than 2 MB.');
    }
    return fs.readFileSync(file, 'utf8');
}

/** The short content digest of a marketplace manifest; stands in for a commit as the catalog's pin. */
export function digestLocalMarketplaceText(text: string): string {
    return createHash('sha256').update(text).digest('hex').slice(0, 40);
}

/**
 * Lists the regular files of a local plugin directory with the same safety rules as a tarball: links (symlinks or
 * hard links), special files and anything outside `root` are refused, and the plugin is bounded in files and bytes.
 * `pluginDir` must already resolve inside `root`.
 */
export function collectLocalPluginFiles(root: string, pluginDir: string): QaapLocalPluginFile[] {
    const realRoot = fs.realpathSync(root);
    const realPlugin = resolveInside(realRoot, pluginDir);
    const files: QaapLocalPluginFile[] = [];
    let bytes = 0;
    const visit = (directory: string, relative: string): void => {
        for (const name of fs.readdirSync(directory).sort()) {
            const absolute = path.join(directory, name);
            const stat = fs.lstatSync(absolute);
            const childRelative = relative ? `${relative}/${name}` : name;
            if (stat.isSymbolicLink()) {
                throw new QaapPluginError('invalid-archive', 'The plugin contains a link.');
            }
            if (stat.isDirectory()) {
                visit(absolute, childRelative);
                continue;
            }
            if (!stat.isFile()) {
                throw new QaapPluginError('invalid-archive', 'The plugin contains a special file.');
            }
            if (stat.nlink > 1) {
                throw new QaapPluginError('invalid-archive', 'The plugin contains a hard link.');
            }
            files.push({ relative: childRelative, absolute, size: stat.size });
            if (files.length > MAX_FILES) {
                throw new QaapPluginError('limit-exceeded', 'The plugin has more than 2000 files.');
            }
            bytes += stat.size;
            if (bytes > MAX_UNPACKED_BYTES) {
                throw new QaapPluginError('limit-exceeded', 'The plugin is larger than 20 MB unpacked.');
            }
        }
    };
    if (!fs.lstatSync(realPlugin).isDirectory()) {
        throw new QaapPluginError('invalid-manifest', 'The plugin directory does not exist in the marketplace.');
    }
    visit(realPlugin, '');
    return files;
}

/** Content digest of a local plugin: the same files, in the same order, give the same value. */
export function digestLocalPlugin(root: string, pluginDir: string): string {
    const hash = createHash('sha256');
    for (const file of collectLocalPluginFiles(root, pluginDir)) {
        hash.update(`${file.relative}\0${file.size}\0`);
        hash.update(fs.readFileSync(file.absolute));
        hash.update('\0');
    }
    return hash.digest('hex').slice(0, 40);
}

/**
 * Copies a local plugin directory into `destination` (created by the caller, empty) after the checks of
 * {@link collectLocalPluginFiles}. Returns `destination`, which then holds the plugin root.
 */
export function copyLocalPlugin(root: string, pluginDir: string, destination: string): string {
    const realRoot = fs.realpathSync(root);
    const realPlugin = resolveInside(realRoot, pluginDir);
    for (const file of collectLocalPluginFiles(realRoot, realPlugin)) {
        const target = path.join(destination, ...file.relative.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        fs.copyFileSync(file.absolute, target, fs.constants.COPYFILE_EXCL);
    }
    return destination;
}

/** The real path of `candidate` when it is `root` or inside it; a plugin that points elsewhere is refused. */
export function resolveInside(root: string, candidate: string): string {
    const real = fs.realpathSync(path.resolve(root, candidate));
    if (!isWithinDirectory(root, real)) {
        throw new QaapPluginError('invalid-input', 'The plugin directory is outside its marketplace.');
    }
    return real;
}
