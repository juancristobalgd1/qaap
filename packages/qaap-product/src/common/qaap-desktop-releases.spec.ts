// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import * as fs from 'fs';
import * as path from 'path';
import { pickLatestCompleteDesktopReleaseTag, pickLatestDesktopReleaseTag, QAAP_DESKTOP_INSTALLERS } from './qaap-desktop-releases';

describe('pickLatestDesktopReleaseTag', () => {

    it('picks the highest desktop version, not the first or the newest created', () => {
        expect(pickLatestDesktopReleaseTag([
            { tag_name: 'desktop-v0.2.0' },
            { tag_name: 'desktop-v0.10.1' },
            { tag_name: 'desktop-v0.9.9' }
        ])).to.equal('desktop-v0.10.1');
    });

    it('ignores drafts and releases that are not desktop ones', () => {
        expect(pickLatestDesktopReleaseTag([
            { tag_name: 'qaap-master-1.71-pre173' },
            { tag_name: 'desktop-v9.0.0', draft: true },
            { tag_name: 'desktop-v1.2.3-beta.1' },
            { tag_name: 'desktop-v0.1.0' }
        ])).to.equal('desktop-v0.1.0');
    });

    it('returns undefined when there is no desktop release', () => {
        expect(pickLatestDesktopReleaseTag([])).to.equal(undefined);
        expect(pickLatestDesktopReleaseTag([{ tag_name: 'v1.0.0' }, { tag_name: 42 }])).to.equal(undefined);
    });
});

describe('pickLatestCompleteDesktopReleaseTag', () => {

    const assets = QAAP_DESKTOP_INSTALLERS.map(name => ({ name, state: 'uploaded' }));

    it('skips a newer release that still lacks an installer or is uploading one', () => {
        expect(pickLatestCompleteDesktopReleaseTag([
            { tag_name: 'desktop-v0.1.12', assets: [...assets.slice(1), { name: assets[0].name, state: 'starter' }] },
            { tag_name: 'desktop-v0.1.11', assets: assets.slice(1) },
            { tag_name: 'desktop-v0.1.9', assets },
            { tag_name: 'desktop-v0.1.10', assets },
        ])).to.equal('desktop-v0.1.10');
    });

    it('skips drafts and survives malformed answers', () => {
        expect(pickLatestCompleteDesktopReleaseTag([
            { tag_name: 'desktop-v0.2.0', draft: true, assets },
            { tag_name: 'desktop-v0.1.9' },
            { tag_name: 'desktop-v0.1.8', assets: 'none' },
        ])).to.equal(undefined);
    });

    it('requires the same installers as the release workflow', () => {
        const workflow = fs.readFileSync(path.resolve(__dirname, '../../../../.github/workflows/qaap-desktop-release.yml'), 'utf8');
        for (const name of QAAP_DESKTOP_INSTALLERS) {
            expect(workflow).to.contain(name);
        }
    });
});
