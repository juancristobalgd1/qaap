// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import URI from '@theia/core/lib/common/uri';
import { MobileProjectsService } from './mobile-projects-service';

disableImportJSDOM();

/** The sync prediction of the open workspace from the URL fragment, before WorkspaceService has resolved it. */
interface WorkspaceUriPrediction {
    workspaceUriFromLocationHash(): URI | undefined;
}

describe('MobileProjectsService workspace prediction from the URL fragment', () => {

    const LAST_WORKSPACE_KEY = (MobileProjectsService as unknown as { LAST_WORKSPACE_KEY: string }).LAST_WORKSPACE_KEY;
    const CLONE = 'file:///workspace/repos/users/alice/acme/web';

    let disableJSDOM: () => void;

    beforeEach(() => {
        disableJSDOM = enableJSDOM();
        window.localStorage.clear();
        window.location.hash = '';
    });

    afterEach(() => {
        window.localStorage.clear();
        window.location.hash = '';
        disableJSDOM();
    });

    /** The service's prediction method, without building the whole service. */
    function predictor(): WorkspaceUriPrediction {
        return Object.create(MobileProjectsService.prototype) as WorkspaceUriPrediction;
    }

    it('predicts the remembered clone for its short address', () => {
        window.localStorage.setItem(LAST_WORKSPACE_KEY, CLONE);
        window.location.hash = '#/acme/web';
        expect(predictor().workspaceUriFromLocationHash()?.toString()).to.equal(CLONE);
    });

    it('predicts the remembered clone for a short address with a trailing slash', () => {
        window.localStorage.setItem(LAST_WORKSPACE_KEY, CLONE);
        window.location.hash = '#/acme/web/';
        expect(predictor().workspaceUriFromLocationHash()?.toString()).to.equal(CLONE);
    });

    it('predicts nothing for a short address when the remembered workspace is another folder', () => {
        window.localStorage.setItem(LAST_WORKSPACE_KEY, 'file:///workspace/repos/users/alice/acme/other');
        window.location.hash = '#/acme/web';
        expect(predictor().workspaceUriFromLocationHash()).to.equal(undefined);
    });

    it('predicts nothing for a short address when nothing is remembered', () => {
        window.location.hash = '#/acme/web';
        expect(predictor().workspaceUriFromLocationHash()).to.equal(undefined);
    });

    it('keeps the literal reading of a long address', () => {
        window.location.hash = '#/workspace/repos/users/alice/acme/web';
        expect(predictor().workspaceUriFromLocationHash()?.toString()).to.equal(CLONE);
    });
});
