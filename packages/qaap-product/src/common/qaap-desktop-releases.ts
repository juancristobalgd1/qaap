// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Repository whose releases carry the installers. Keep in sync with the `publish` block of `examples/electron/electron-builder.yml`. */
export const QAAP_DESKTOP_RELEASES_API_URL = 'https://api.github.com/repos/juancristobalgd1/qaap/releases?per_page=50';

/** Base of the per-tag download folder that holds the installers and the electron-updater feed (`latest*.yml`). */
export const QAAP_DESKTOP_RELEASE_DOWNLOAD_BASE_URL = 'https://github.com/juancristobalgd1/qaap/releases/download';

/** Installer for Macs with an Intel chip. */
export const QAAP_DESKTOP_MAC_INTEL_INSTALLER = 'Qaap-mac-x64.dmg';

/** Installers every published desktop release carries, under fixed names. See `doc/qaap-desktop-release.md`. */
export const QAAP_DESKTOP_INSTALLERS: readonly string[] = [
    'Qaap-mac-arm64.dmg',
    QAAP_DESKTOP_MAC_INTEL_INSTALLER,
    'Qaap-win-x64.exe',
    'Qaap-linux-x86_64.AppImage',
    'Qaap-linux-x86_64.deb',
];

const DESKTOP_TAG_PATTERN = /^desktop-v(\d+)\.(\d+)\.(\d+)$/;

/**
 * The newest desktop release tag (`desktop-vX.Y.Z`, highest version) among the repository's releases, skipping
 * drafts and every release that is not a desktop one (the repository also publishes other releases, so the
 * "latest release" shortcut of electron-updater's GitHub provider would pick the wrong one).
 */
export function pickLatestDesktopReleaseTag(releases: ReadonlyArray<{ readonly tag_name?: unknown; readonly draft?: unknown }>): string | undefined {
    let best: { tag: string; parts: number[] } | undefined;
    for (const release of releases) {
        const match = typeof release.tag_name === 'string' && !release.draft ? DESKTOP_TAG_PATTERN.exec(release.tag_name) : null;
        if (!match) {
            continue;
        }
        const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
        if (!best || compareVersionParts(parts, best.parts) > 0) {
            best = { tag: release.tag_name as string, parts };
        }
    }
    return best?.tag;
}

function compareVersionParts(a: number[], b: number[]): number {
    for (let index = 0; index < 3; index++) {
        if (a[index] !== b[index]) {
            return a[index] - b[index];
        }
    }
    return 0;
}

/** The part of a GitHub release this module reads. Fields are `unknown`: the answer comes from the network. */
export interface QaapDesktopReleaseInfo {
    readonly tag_name?: unknown;
    readonly draft?: unknown;
    readonly assets?: unknown;
}

/** Like {@link pickLatestDesktopReleaseTag}, but only among releases whose {@link QAAP_DESKTOP_INSTALLERS} are all uploaded. */
export function pickLatestCompleteDesktopReleaseTag(releases: ReadonlyArray<QaapDesktopReleaseInfo>): string | undefined {
    return pickLatestDesktopReleaseTag(releases.filter(release => {
        const assets: ReadonlyArray<{ readonly name?: unknown; readonly state?: unknown }> = Array.isArray(release.assets) ? release.assets : [];
        return QAAP_DESKTOP_INSTALLERS.every(name => assets.some(asset => asset?.name === name && asset.state === 'uploaded'));
    }));
}
