// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { parseQaapShortUrlPath, qaapHostedCloneOfPath, toQaapWorkspaceUrlPath } from './qaap-workspace-url-path';

describe('qaap-workspace-url-path', () => {

    describe('qaapHostedCloneOfPath', () => {
        it('resolves exactly /workspace/repos/users/{login}/{owner}/{repo}', () => {
            expect(qaapHostedCloneOfPath('/workspace/repos/users/alice/acme/web')).to.deep.equal({ login: 'alice', owner: 'acme', repo: 'web' });
        });

        it('tolerates trailing slashes', () => {
            expect(qaapHostedCloneOfPath('/workspace/repos/users/alice/acme/web/')).to.deep.equal({ login: 'alice', owner: 'acme', repo: 'web' });
            expect(qaapHostedCloneOfPath('/workspace/repos/users/alice/acme/web//')).to.deep.equal({ login: 'alice', owner: 'acme', repo: 'web' });
        });

        it('preserves mixed case and repo names with dots', () => {
            expect(qaapHostedCloneOfPath('/workspace/repos/users/Alice/Acme/My.Web.js')).to.deep.equal({ login: 'Alice', owner: 'Acme', repo: 'My.Web.js' });
        });

        it('rejects a subfolder of a clone', () => {
            expect(qaapHostedCloneOfPath('/workspace/repos/users/alice/acme/web/src')).to.equal(undefined);
        });

        it('rejects the legacy flat layout /workspace/repos/{owner}/{repo}', () => {
            expect(qaapHostedCloneOfPath('/workspace/repos/acme/web')).to.equal(undefined);
        });

        it('rejects a {repo}.worktrees container', () => {
            expect(qaapHostedCloneOfPath('/workspace/repos/users/alice/acme/web.worktrees')).to.equal(undefined);
        });

        it('rejects paths outside the hosted root, worktrees, desktop and UNC paths', () => {
            expect(qaapHostedCloneOfPath('/tmp/qaap-worktrees/alice/e4f97671')).to.equal(undefined);
            expect(qaapHostedCloneOfPath('/Users/jc/.qaap/workspaces/users/_dev/acme/web')).to.equal(undefined);
            expect(qaapHostedCloneOfPath('//host/share/acme/web')).to.equal(undefined);
            expect(qaapHostedCloneOfPath('/workspace/repos/users/alice/acme')).to.equal(undefined);
            expect(qaapHostedCloneOfPath(undefined)).to.equal(undefined);
        });
    });

    describe('toQaapWorkspaceUrlPath', () => {
        it('shortens an exact clone to /{owner}/{repo}, whatever the login', () => {
            expect(toQaapWorkspaceUrlPath('/workspace/repos/users/alice/acme/web')).to.equal('/acme/web');
            expect(toQaapWorkspaceUrlPath('/workspace/repos/users/bob/acme/web')).to.equal('/acme/web');
        });

        it('keeps the rest of a path below a clone', () => {
            expect(toQaapWorkspaceUrlPath('/workspace/repos/users/alice/acme/web/src/app')).to.equal('/acme/web/src/app');
        });

        it('leaves the legacy flat layout, worktrees and other paths unchanged', () => {
            expect(toQaapWorkspaceUrlPath('/workspace/repos/acme/web')).to.equal('/workspace/repos/acme/web');
            expect(toQaapWorkspaceUrlPath('/tmp/qaap-worktrees/alice/e4f97671')).to.equal('/tmp/qaap-worktrees/alice/e4f97671');
            expect(toQaapWorkspaceUrlPath('/Users/jc/.qaap/workspaces/users/_dev/acme/web')).to.equal('/Users/jc/.qaap/workspaces/users/_dev/acme/web');
            expect(toQaapWorkspaceUrlPath('//host/share/acme/web')).to.equal('//host/share/acme/web');
            expect(toQaapWorkspaceUrlPath('/workspace/repos/users/alice/acme/web.worktrees/t1')).to.equal('/workspace/repos/users/alice/acme/web.worktrees/t1');
        });
    });

    describe('parseQaapShortUrlPath', () => {
        it('parses exactly two non-empty segments', () => {
            expect(parseQaapShortUrlPath('/acme/web')).to.deep.equal({ owner: 'acme', repo: 'web' });
            expect(parseQaapShortUrlPath('/Acme/My.Web')).to.deep.equal({ owner: 'Acme', repo: 'My.Web' });
        });

        it('tolerates trailing slashes', () => {
            expect(parseQaapShortUrlPath('/me/app/')).to.deep.equal({ owner: 'me', repo: 'app' });
            expect(parseQaapShortUrlPath('/me/app//')).to.deep.equal({ owner: 'me', repo: 'app' });
        });

        it('rejects other depths, empty and dot segments, and UNC paths', () => {
            expect(parseQaapShortUrlPath('/acme')).to.equal(undefined);
            expect(parseQaapShortUrlPath('/acme/web/src')).to.equal(undefined);
            expect(parseQaapShortUrlPath('/acme/')).to.equal(undefined);
            expect(parseQaapShortUrlPath('/')).to.equal(undefined);
            expect(parseQaapShortUrlPath('/acme//web')).to.equal(undefined);
            expect(parseQaapShortUrlPath('/./web')).to.equal(undefined);
            expect(parseQaapShortUrlPath('/acme/..')).to.equal(undefined);
            expect(parseQaapShortUrlPath('//acme/web')).to.equal(undefined);
            expect(parseQaapShortUrlPath('acme/web')).to.equal(undefined);
            expect(parseQaapShortUrlPath('')).to.equal(undefined);
            expect(parseQaapShortUrlPath(undefined)).to.equal(undefined);
        });
    });
});
