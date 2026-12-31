// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { QAAP_DESKTOP_INSTALLERS, QaapDesktopReleaseInfo } from '../common/qaap-desktop-releases';
import { QAAP_DESKTOP_DOWNLOAD_ENV, QaapDesktopDownloadLinksService, resolveQaapDesktopDownloadLinks } from './qaap-desktop-download-links';

describe('resolveQaapDesktopDownloadLinks', () => {

    it('returns no links when no installer variable is set', () => {
        expect(resolveQaapDesktopDownloadLinks({})).to.deep.equal({});
    });

    it('maps each platform variable to its installer URL', () => {
        const links = resolveQaapDesktopDownloadLinks({
            QAAP_DESKTOP_DOWNLOAD_URL_MAC: 'https://downloads.example.com/Qaap.dmg',
            QAAP_DESKTOP_DOWNLOAD_URL_WIN: 'https://downloads.example.com/Qaap-setup.exe',
            QAAP_DESKTOP_DOWNLOAD_URL_LINUX: 'https://downloads.example.com/Qaap.AppImage',
        });
        expect(links).to.deep.equal({
            mac: 'https://downloads.example.com/Qaap.dmg',
            windows: 'https://downloads.example.com/Qaap-setup.exe',
            linux: 'https://downloads.example.com/Qaap.AppImage',
        });
    });

    it('uses the documented variable names', () => {
        expect(QAAP_DESKTOP_DOWNLOAD_ENV).to.deep.equal({
            mac: 'QAAP_DESKTOP_DOWNLOAD_URL_MAC',
            windows: 'QAAP_DESKTOP_DOWNLOAD_URL_WIN',
            linux: 'QAAP_DESKTOP_DOWNLOAD_URL_LINUX',
        });
    });

    it('drops non-https, credentialed, relative and malformed URLs', () => {
        const links = resolveQaapDesktopDownloadLinks({
            QAAP_DESKTOP_DOWNLOAD_URL_MAC: 'http://downloads.example.com/Qaap.dmg',
            QAAP_DESKTOP_DOWNLOAD_URL_WIN: 'https://user:secret@downloads.example.com/Qaap.exe',
            QAAP_DESKTOP_DOWNLOAD_URL_LINUX: '/Qaap.AppImage',
        });
        expect(links).to.deep.equal({});
    });

    it('trims whitespace and ignores blank values', () => {
        const links = resolveQaapDesktopDownloadLinks({
            QAAP_DESKTOP_DOWNLOAD_URL_MAC: '  https://downloads.example.com/Qaap.dmg  ',
            QAAP_DESKTOP_DOWNLOAD_URL_WIN: '   ',
        });
        expect(links).to.deep.equal({ mac: 'https://downloads.example.com/Qaap.dmg' });
    });
});

describe('QaapDesktopDownloadLinksService', () => {

    const BASE = 'https://github.com/juancristobalgd1/qaap/releases';
    const release = (version: string): QaapDesktopReleaseInfo => ({
        tag_name: `desktop-v${version}`, assets: QAAP_DESKTOP_INSTALLERS.map(name => ({ name, state: 'uploaded' }))
    });
    const OWN_ENV = {
        QAAP_DESKTOP_DOWNLOAD_URL_MAC: `${BASE}/download/desktop-v0.1.0/Qaap-mac-arm64.dmg`,
        QAAP_DESKTOP_DOWNLOAD_URL_WIN: `${BASE}/latest/download/Qaap-win-x64.exe`,
    };

    class TestService extends QaapDesktopDownloadLinksService {
        protected override readonly firstAnswerTimeoutMs = 5;
        calls = 0;
        clock = 1;
        answer: () => Promise<QaapDesktopReleaseInfo[]> = async () => [release('0.1.115')];
        protected override fetchReleases(): Promise<QaapDesktopReleaseInfo[]> {
            this.calls++;
            return this.answer();
        }
        protected override now(): number {
            return this.clock;
        }
    }

    const warn = console.warn;
    beforeEach(() => { console.warn = () => undefined; });
    afterEach(() => { console.warn = warn; });

    it('moves links into our releases to the newest one and leaves other hosts alone', async () => {
        const service = new TestService();
        expect(await service.getLinks({ ...OWN_ENV, QAAP_DESKTOP_DOWNLOAD_URL_LINUX: 'https://downloads.example.com/Qaap.AppImage' })).to.deep.equal({
            mac: `${BASE}/download/desktop-v0.1.115/Qaap-mac-arm64.dmg`,
            macIntel: `${BASE}/download/desktop-v0.1.115/Qaap-mac-x64.dmg`,
            windows: `${BASE}/download/desktop-v0.1.115/Qaap-win-x64.exe`,
            linux: 'https://downloads.example.com/Qaap.AppImage',
        });
    });

    it('offers no Intel installer next to a Mac link hosted elsewhere', async () => {
        const links = await new TestService().getLinks({ ...OWN_ENV, QAAP_DESKTOP_DOWNLOAD_URL_MAC: 'https://downloads.example.com/Qaap.dmg' });
        expect(Object.keys(links)).to.have.members(['mac', 'windows']);
    });

    it('never asks GitHub when no link points to our releases', async () => {
        const service = new TestService();
        expect(await service.getLinks({})).to.deep.equal({});
        await service.getLinks({ QAAP_DESKTOP_DOWNLOAD_URL_MAC: 'https://downloads.example.com/Qaap-mac-arm64.dmg' });
        expect(service.calls).to.equal(0);
    });

    it('shares one request between visitors until the answer is old', async () => {
        const service = new TestService();
        await Promise.all([service.getLinks(OWN_ENV), service.getLinks(OWN_ENV)]);
        await service.getLinks(OWN_ENV);
        expect(service.calls).to.equal(1);
        service.answer = async () => [release('0.1.116')];
        service.clock += 15 * 60 * 1000;
        // The known release is served at once while the new one is read.
        expect((await service.getLinks(OWN_ENV)).mac).to.contain('desktop-v0.1.115');
        await new Promise(resolve => setImmediate(resolve));
        expect((await service.getLinks(OWN_ENV)).mac).to.contain('desktop-v0.1.116');
        expect(service.calls).to.equal(2);
    });

    it('serves the configured links when GitHub fails or is slow, and does not retry on every visit', async () => {
        const failing = new TestService();
        failing.answer = async () => { throw new Error('offline'); };
        const configured = await failing.getLinks(OWN_ENV);
        expect(configured.mac).to.equal(OWN_ENV.QAAP_DESKTOP_DOWNLOAD_URL_MAC);
        expect(configured.macIntel, 'not promised for an unknown release').to.equal(undefined);
        await failing.getLinks(OWN_ENV);
        expect(failing.calls).to.equal(1);

        const slow = new TestService();
        slow.answer = () => new Promise(() => undefined);
        expect((await slow.getLinks(OWN_ENV)).mac).to.equal(OWN_ENV.QAAP_DESKTOP_DOWNLOAD_URL_MAC);
    });

    it('keeps the last known release when a later refresh fails', async () => {
        const service = new TestService();
        await service.getLinks(OWN_ENV);
        service.answer = async () => [];
        service.clock += 15 * 60 * 1000;
        await service.getLinks(OWN_ENV);
        await new Promise(resolve => setImmediate(resolve));
        expect((await service.getLinks(OWN_ENV)).mac).to.contain('desktop-v0.1.115');
    });
});
