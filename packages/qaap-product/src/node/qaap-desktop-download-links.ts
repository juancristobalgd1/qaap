// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { injectable } from '@theia/core/shared/inversify';
import {
    pickLatestCompleteDesktopReleaseTag, QAAP_DESKTOP_INSTALLERS, QAAP_DESKTOP_MAC_INTEL_INSTALLER, QAAP_DESKTOP_RELEASE_DOWNLOAD_BASE_URL,
    QAAP_DESKTOP_RELEASES_API_URL, QaapDesktopReleaseInfo
} from '../common/qaap-desktop-releases';

/** Desktop platforms with an installer link. Mirrors the browser detection in `landing/qaap-desktop-download.js`. */
export type QaapDesktopDownloadLinkPlatform = 'mac' | 'windows' | 'linux';

/** `macIntel` has no variable of its own: it accompanies a `mac` link into Qaap's own releases. */
export type QaapDesktopDownloadLinks = Partial<Record<QaapDesktopDownloadLinkPlatform | 'macIntel', string>>;

/** Environment variable that holds the installer URL of each platform. Unset means no invitation for it. */
export const QAAP_DESKTOP_DOWNLOAD_ENV: Readonly<Record<QaapDesktopDownloadLinkPlatform, string>> = {
    mac: 'QAAP_DESKTOP_DOWNLOAD_URL_MAC',
    windows: 'QAAP_DESKTOP_DOWNLOAD_URL_WIN',
    linux: 'QAAP_DESKTOP_DOWNLOAD_URL_LINUX',
};

/** Public path of the JSON document the landing page reads. */
export const QAAP_DESKTOP_DOWNLOAD_LINKS_PATH = '/qaap/desktop-downloads.json';

/**
 * Installer URLs per platform, read from the environment. Only absolute `https:` URLs without credentials
 * are accepted: anything else is dropped, so a typo never renders a broken or unsafe link.
 */
export function resolveQaapDesktopDownloadLinks(env: NodeJS.ProcessEnv = process.env): QaapDesktopDownloadLinks {
    const links: QaapDesktopDownloadLinks = {};
    for (const platform of Object.keys(QAAP_DESKTOP_DOWNLOAD_ENV) as QaapDesktopDownloadLinkPlatform[]) {
        const url = normalizeHttpsUrl(env[QAAP_DESKTOP_DOWNLOAD_ENV[platform]]);
        if (url) {
            links[platform] = url;
        }
    }
    return links;
}

function normalizeHttpsUrl(raw: string | undefined): string | undefined {
    const value = raw?.trim();
    if (!value) {
        return undefined;
    }
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password) {
            return undefined;
        }
        return url.toString();
    } catch {
        return undefined;
    }
}

const QAAP_RELEASES_BASE_URL = QAAP_DESKTOP_RELEASE_DOWNLOAD_BASE_URL.replace(/\/download$/, '');

/** Installer name of a link into Qaap's own GitHub releases (by tag or `/latest`); undefined for any other URL. */
function ownReleaseInstaller(url: string): string | undefined {
    return QAAP_DESKTOP_INSTALLERS.find(name =>
        url === `${QAAP_RELEASES_BASE_URL}/latest/download/${name}`
        || (url.startsWith(`${QAAP_DESKTOP_RELEASE_DOWNLOAD_BASE_URL}/desktop-v`) && url.endsWith(`/${name}`)));
}

/**
 * The installer links of the landing page. A configured link into Qaap's own GitHub releases always moves to the
 * newest complete release, so the page does not fall behind when a version is published; a link hosted anywhere
 * else is served as configured. Without an answer from GitHub, the last known release (or the configured link) is used.
 */
@injectable()
export class QaapDesktopDownloadLinksService {

    /** Unauthenticated GitHub allows 60 requests per hour and address, so the answer is shared between visitors. */
    protected readonly refreshIntervalMs: number = 15 * 60 * 1000;
    protected readonly retryIntervalMs: number = 5 * 60 * 1000;
    protected readonly requestTimeoutMs: number = 10 * 1000;
    /** Longest a visitor waits for GitHub, only while no release is known yet. */
    protected readonly firstAnswerTimeoutMs: number = 3 * 1000;

    protected latestTag: string | undefined;
    protected nextRefreshAt = 0;
    protected refreshing: Promise<void> | undefined;

    async getLinks(env: NodeJS.ProcessEnv = process.env): Promise<QaapDesktopDownloadLinks> {
        const links = resolveQaapDesktopDownloadLinks(env);
        const platforms = (Object.keys(links) as QaapDesktopDownloadLinkPlatform[]).filter(platform => ownReleaseInstaller(links[platform]!));
        if (!platforms.length) {
            return links;
        }
        const refresh = this.refreshIfDue();
        if (!this.latestTag && refresh) {
            await this.waitAtMost(refresh, this.firstAnswerTimeoutMs);
        }
        if (this.latestTag) {
            for (const platform of platforms) {
                links[platform] = `${QAAP_DESKTOP_RELEASE_DOWNLOAD_BASE_URL}/${this.latestTag}/${ownReleaseInstaller(links[platform]!)}`;
            }
            // Only for a known release: it is complete, so it has the Intel installer too.
            if (platforms.includes('mac')) {
                links.macIntel = `${QAAP_DESKTOP_RELEASE_DOWNLOAD_BASE_URL}/${this.latestTag}/${QAAP_DESKTOP_MAC_INTEL_INSTALLER}`;
            }
        }
        return links;
    }

    /** The refresh in progress, a new one when due, or undefined. The promise never rejects. */
    protected refreshIfDue(): Promise<void> | undefined {
        if (!this.refreshing && this.now() >= this.nextRefreshAt) {
            this.refreshing = this.refresh().finally(() => { this.refreshing = undefined; });
        }
        return this.refreshing;
    }

    protected async refresh(): Promise<void> {
        try {
            const tag = pickLatestCompleteDesktopReleaseTag(await this.fetchReleases());
            if (!tag) {
                throw new Error('no complete desktop release found');
            }
            this.latestTag = tag;
            this.nextRefreshAt = this.now() + this.refreshIntervalMs;
        } catch (error) {
            this.nextRefreshAt = this.now() + this.retryIntervalMs;
            console.warn(`[qaap-desktop-downloads] could not read the latest release: ${error instanceof Error ? error.message : error}`);
        }
    }

    protected async fetchReleases(): Promise<QaapDesktopReleaseInfo[]> {
        const response = await fetch(QAAP_DESKTOP_RELEASES_API_URL, {
            headers: { Accept: 'application/vnd.github+json' },
            signal: AbortSignal.timeout(this.requestTimeoutMs),
        });
        if (!response.ok) {
            throw new Error(`GitHub releases answered ${response.status}`);
        }
        const releases: unknown = await response.json();
        return Array.isArray(releases) ? releases : [];
    }

    protected async waitAtMost(promise: Promise<void>, timeoutMs: number): Promise<void> {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([promise, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
        clearTimeout(timer);
    }

    protected now(): number {
        return Date.now();
    }
}
