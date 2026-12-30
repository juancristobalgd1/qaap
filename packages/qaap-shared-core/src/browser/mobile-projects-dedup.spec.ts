// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import URI from '@theia/core/lib/common/uri';
import { deduplicateMobileProjectEntries, inheritGithubIdentity, withoutRemovedMobileProjects } from './mobile-projects-dedup';
import type { MobileProjectEntry } from './mobile-projects-types';

const ctx = {
    normalizeName: (name: string | undefined): string | undefined => {
        const normalized = name?.trim().toLowerCase();
        return normalized || undefined;
    },
    cwdFromUri: (uri: URI | undefined): string | undefined => uri?.path.toString(),
    projectActivityTime: () => 0,
};

function project(partial: Partial<MobileProjectEntry> & Pick<MobileProjectEntry, 'id' | 'name'>): MobileProjectEntry {
    return {
        color: '#000',
        branch: 'main',
        status: 'idle',
        task: '',
        progress: 0,
        agents: [],
        lastActive: '—',
        tokens: '—',
        cost: '—',
        pinned: false,
        isCurrent: false,
        ...partial,
    };
}

describe('mobile-projects-dedup', () => {

    it('keeps the workspace card when github also marks the same repo as current', () => {
        const uri = new URI('file:///workspace/landig-page');
        const workspace = project({
            id: 'ws:file:///workspace/landig-page',
            name: 'Landig-Page',
            uri,
            isCurrent: true,
        });
        const github = project({
            id: 'github:owner/Landig-Page',
            name: 'landig-page',
            uri,
            isCurrent: true,
            github: {
                owner: 'owner',
                name: 'Landig-Page',
                fullName: 'owner/Landig-Page',
                htmlUrl: 'https://github.com/owner/Landig-Page',
                private: false,
            },
        });

        const deduped = deduplicateMobileProjectEntries([github, workspace], ctx);

        expect(deduped).to.have.length(1);
        expect(deduped[0].id).to.equal(workspace.id);
        expect(deduped[0].isCurrent).to.equal(true);
    });

    it('drops a recent card that matches the current workspace by normalized name', () => {
        const uri = new URI('file:///workspace/landig-page');
        const workspace = project({
            id: 'ws:file:///workspace/landig-page',
            name: 'Landig-Page',
            uri,
            isCurrent: true,
        });
        const recent = project({
            id: 'recent:file:///workspace/landig-page',
            name: 'landig-page',
            uri,
        });

        const deduped = deduplicateMobileProjectEntries([recent, workspace], ctx);

        expect(deduped).to.have.length(1);
        expect(deduped[0].id).to.equal(workspace.id);
    });

    it('drops a github card for the current repo even when its URI differs (legacy vs per-user clone path)', () => {
        const workspace = project({
            id: 'ws:file:///workspace/repos/users/jcristgd/Vamello',
            name: 'Vamello',
            uri: new URI('file:///workspace/repos/users/jcristgd/Vamello'),
            isCurrent: true,
        });
        const github = project({
            id: 'github:jcristgd/Vamello',
            name: 'Vamello',
            uri: new URI('file:///workspace/repos/Vamello'),
            github: {
                owner: 'jcristgd',
                name: 'Vamello',
                fullName: 'jcristgd/Vamello',
                htmlUrl: 'https://github.com/jcristgd/Vamello',
                private: true,
            },
        });

        const deduped = deduplicateMobileProjectEntries([github, workspace], ctx);

        expect(deduped).to.have.length(1);
        expect(deduped[0].id).to.equal(workspace.id);
    });

    it('drops a custom card matching the current repo by name with no URI at all', () => {
        const workspace = project({
            id: 'ws:file:///workspace/repos/users/jcristgd/Vamello',
            name: 'Vamello',
            uri: new URI('file:///workspace/repos/users/jcristgd/Vamello'),
            isCurrent: true,
        });
        const custom = project({
            id: 'custom:1234567890',
            name: 'vamello',
        });

        const deduped = deduplicateMobileProjectEntries([custom, workspace], ctx);

        expect(deduped).to.have.length(1);
        expect(deduped[0].id).to.equal(workspace.id);
    });

    it('keeps a same-named repo from a DIFFERENT github owner next to the current workspace', () => {
        const workspace = project({
            id: 'ws:file:///workspace/repos/users/alice/demo',
            name: 'demo',
            uri: new URI('file:///workspace/repos/users/alice/demo'),
            isCurrent: true,
            github: {
                owner: 'alice',
                name: 'demo',
                fullName: 'alice/demo',
                htmlUrl: 'https://github.com/alice/demo',
                private: false,
            },
        });
        const foreign = project({
            id: 'github:bob/demo',
            name: 'demo',
            github: {
                owner: 'bob',
                name: 'demo',
                fullName: 'bob/demo',
                htmlUrl: 'https://github.com/bob/demo',
                private: false,
            },
        });

        const deduped = deduplicateMobileProjectEntries([foreign, workspace], ctx);

        expect(deduped.map(candidate => candidate.id).sort()).to.deep.equal([foreign.id, workspace.id].sort());
    });

    it('keeps a non-current project whose name differs from the current workspace', () => {
        const workspace = project({
            id: 'ws:file:///workspace/repos/users/jcristgd/Vamello',
            name: 'Vamello',
            uri: new URI('file:///workspace/repos/users/jcristgd/Vamello'),
            isCurrent: true,
        });
        const other = project({
            id: 'github:jcristgd/otra-cosa',
            name: 'otra-cosa',
            uri: new URI('file:///workspace/repos/users/jcristgd/otra-cosa'),
            github: {
                owner: 'jcristgd',
                name: 'otra-cosa',
                fullName: 'jcristgd/otra-cosa',
                htmlUrl: 'https://github.com/jcristgd/otra-cosa',
                private: false,
            },
        });

        const deduped = deduplicateMobileProjectEntries([other, workspace], ctx);

        expect(deduped).to.have.length(2);
    });

    it('keeps distinct projects that only share a basename in different folders', () => {
        const alpha = project({
            id: 'recent:file:///workspace/alpha/demo',
            name: 'demo',
            uri: new URI('file:///workspace/alpha/demo'),
        });
        const beta = project({
            id: 'recent:file:///workspace/beta/demo',
            name: 'demo',
            uri: new URI('file:///workspace/beta/demo'),
        });

        const deduped = deduplicateMobileProjectEntries([alpha, beta], ctx);

        expect(deduped).to.have.length(2);
    });

    it('keeps github repos with the same name under different owners', () => {
        const alpha = project({
            id: 'github:alpha/demo',
            name: 'demo',
            github: {
                owner: 'alpha',
                name: 'demo',
                fullName: 'alpha/demo',
                htmlUrl: 'https://github.com/alpha/demo',
                private: false,
            },
        });
        const beta = project({
            id: 'github:beta/demo',
            name: 'demo',
            github: {
                owner: 'beta',
                name: 'demo',
                fullName: 'beta/demo',
                htmlUrl: 'https://github.com/beta/demo',
                private: false,
            },
        });

        const deduped = deduplicateMobileProjectEntries([alpha, beta], ctx);

        expect(deduped.map(candidate => candidate.id)).to.deep.equal([alpha.id, beta.id]);
    });

    it('drops a github card when a recent workspace points at the same cloned repo', () => {
        const uri = new URI('file:///workspace/repos/users/jcristgd/acme/cloud-spark-dev');
        const recent = project({
            id: `recent:${uri.toString()}`,
            name: 'cloud-spark-dev',
            uri,
        });
        const github = project({
            id: 'github:acme/cloud-spark-dev',
            name: 'cloud-spark-dev',
            github: {
                owner: 'acme',
                name: 'cloud-spark-dev',
                fullName: 'acme/cloud-spark-dev',
                htmlUrl: 'https://github.com/acme/cloud-spark-dev',
                private: false,
            },
        });

        const deduped = deduplicateMobileProjectEntries([github, recent], ctx);

        expect(deduped).to.have.length(1);
        expect(deduped[0].id).to.equal(recent.id);
    });

    describe('inheritGithubIdentity', () => {
        const github = (fullName: string): MobileProjectEntry => {
            const [owner, name] = fullName.split('/');
            return project({ id: `github:${fullName}`, name, github: { owner, name, fullName, htmlUrl: `https://github.com/${fullName}`, private: false } });
        };
        const recent = (path: string): MobileProjectEntry => project({ id: `recent:file://${path}`, name: 'card', uri: new URI(`file://${path}`) });

        it('gives a workspace card the identity of its own clone, spelled like the folder', () => {
            const card = recent('/workspace/repos/users/ana/Acme/SHOP');
            const [kept] = inheritGithubIdentity([card], [github('acme/shop'), github('Acme/SHOP')], ctx.cwdFromUri);
            expect(kept.id).to.equal(card.id);
            expect(kept.github?.fullName).to.equal('Acme/SHOP');
            expect(inheritGithubIdentity([card], [github('acme/shop')], ctx.cwdFromUri)[0].github?.fullName).to.equal('acme/shop');
        });

        it('leaves other folders alone: another repository, a legacy checkout, a plain local folder and a folder inside the clone', () => {
            const cards = [recent('/workspace/repos/users/ana/acme/other'), recent('/workspace/repos/acme/shop'),
                recent('/Users/ana/shop'), recent('/workspace/repos/users/ana/acme/shop/packages/web')];
            expect(inheritGithubIdentity(cards, [github('acme/shop')], ctx.cwdFromUri)).to.deep.equal(cards);
        });
    });

    it('drops a ws session card when a github card describes the same hosted clone', () => {
        const uri = new URI('file:///workspace/repos/users/jcristgd/acme/cloud-spark-dev');
        const workspaceSession = project({
            id: `ws:${uri.toString()}`,
            name: 'cloud-spark-dev',
            uri,
        });
        const github = project({
            id: 'github:acme/cloud-spark-dev',
            name: 'cloud-spark-dev',
            github: {
                owner: 'acme',
                name: 'cloud-spark-dev',
                fullName: 'acme/cloud-spark-dev',
                htmlUrl: 'https://github.com/acme/cloud-spark-dev',
                private: false,
            },
        });

        const deduped = deduplicateMobileProjectEntries([github, workspaceSession], ctx);

        expect(deduped).to.have.length(1);
        expect(deduped[0].id).to.equal(workspaceSession.id);
    });

    it('keeps distinct repositories stored in ambiguous legacy per-user paths', () => {
        const first = project({
            id: 'recent:file:///workspace/repos/users/jcristgd/first-project',
            name: 'first-project',
            uri: new URI('file:///workspace/repos/users/jcristgd/first-project'),
        });
        const second = project({
            id: 'recent:file:///workspace/repos/users/jcristgd/second-project',
            name: 'second-project',
            uri: new URI('file:///workspace/repos/users/jcristgd/second-project'),
        });

        const deduped = deduplicateMobileProjectEntries([first, second], ctx);

        expect(deduped.map(candidate => candidate.id)).to.deep.equal([first.id, second.id]);
    });

});

// Production (juancristobalgd1, Oct 7 2026): vyyq was removed (`github:` removal recorded), but its
// `recent:`/`ws:` rows and the open workspace kept listing it in the hub.
describe('withoutRemovedMobileProjects', () => {

    const clone = 'file:///workspace/repos/users/juancristobalgd1/juancristobalgd1/vyyq';
    const removed = new Set(['github:juancristobalgd1/vyyq']);

    it('drops every card of a removed repository, whatever key it carries', () => {
        const entries = [
            project({ id: `recent:${clone}`, name: 'vyyq', uri: new URI(clone) }),
            project({ id: `ws:${clone}`, name: 'vyyq', uri: new URI(clone), isCurrent: true }),
            project({ id: 'github:JuanCristobalGD1/vyyq', name: 'vyyq' }),
            project({
                id: 'custom:vyyq', name: 'vyyq',
                github: { owner: 'juancristobalgd1', name: 'vyyq', fullName: 'juancristobalgd1/vyyq', htmlUrl: '', private: false },
            }),
            project({ id: 'ws:file:///workspace/repos/users/juancristobalgd1/juancristobalgd1/other', name: 'other',
                uri: new URI('file:///workspace/repos/users/juancristobalgd1/juancristobalgd1/other') }),
        ];

        expect(withoutRemovedMobileProjects(entries, removed, ctx.cwdFromUri).map(entry => entry.id))
            .to.deep.equal(['ws:file:///workspace/repos/users/juancristobalgd1/juancristobalgd1/other']);
    });

    it('keeps everything when nothing was removed', () => {
        const entries = [project({ id: `recent:${clone}`, name: 'vyyq', uri: new URI(clone) })];
        expect(withoutRemovedMobileProjects(entries, new Set(), ctx.cwdFromUri)).to.deep.equal(entries);
    });
});
