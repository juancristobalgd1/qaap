// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
//
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableImportJSDOM = enableJSDOM();
import { expect } from 'chai';
import * as sinon from 'sinon';
import { Disposable } from '@theia/core/lib/common/disposable';
import { useSuiteAnimationFrameStub, useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import type { StickyComposerContextEntry } from '@theia/qaap-shared-core/lib/common/qaap-composer-context-entry';
import { projectComposerDraftStorageKey } from '../common/qaap-project-composer-draft';
import type { MobileProjectsStickyComposerColumnUi } from './mobile-projects-sticky-composer-column-ui';
import { MobileProjectsStickyComposerRenderUi } from './mobile-projects-sticky-composer-render-ui';
disableImportJSDOM();

type ColumnOptions = Parameters<MobileProjectsStickyComposerColumnUi['buildStickyComposerColumn']>[0];

describe('sticky composer submit restore keeps attachments', () => {

    useSuiteJSDOM();
    useSuiteAnimationFrameStub();

    const projectA = { id: 'pA', name: 'Alpha' } as unknown as MobileProjectEntry;
    const projectB = { id: 'pB', name: 'Beta' } as unknown as MobileProjectEntry;
    const DRAFT = 'fix the login redirect';

    let ui: MobileProjectsStickyComposerRenderUi;
    let host: Record<string, unknown>;
    let options: ColumnOptions;
    let submit: sinon.SinonStub;
    let revoke: sinon.SinonStub;
    let activeProject: MobileProjectEntry;

    const context = (): StickyComposerContextEntry[] => host.stickyComposerContext as StickyComposerContextEntry[];
    const attachment = (id: string, preview: string): StickyComposerContextEntry => ({
        id,
        request: { variable: { id: 'file', name: 'file', description: '' }, arg: `${id}.png` },
        localPreviewSrc: preview,
    });
    const plugin = (id: string): StickyComposerContextEntry => ({
        id: `plugin-${id}`,
        request: { variable: { id: 'qaap.plugin', name: 'plugin', description: '' }, arg: id },
        plugin: { id, name: id },
    });

    async function submitDraft(draft = DRAFT): Promise<void> {
        window.sessionStorage.removeItem(projectComposerDraftStorageKey(projectA.id));
        host.stickyComposerDraft = '';
        options.onSubmitWithValidation!(draft, { text: draft, source: draft }, () => options.setDraft(''));
        await new Promise(resolve => setTimeout(resolve, 0));
    }

    beforeEach(() => {
        activeProject = projectA;
        document.body.replaceChildren();
        window.sessionStorage.clear();
        const root = document.createElement('div');
        const stickyComposerHost = document.createElement('div');
        root.append(stickyComposerHost);
        document.body.append(root);
        revoke = sinon.stub(URL, 'revokeObjectURL');
        submit = sinon.stub().resolves(false);
        options = {} as ColumnOptions;
        host = {
            root,
            stickyComposerHost,
            stickyComposerContextUsageDispose: Disposable.NULL,
            projects: [projectA, projectB],
            filter: {},
            hubQueryUi: {
                applyFilter: (items: MobileProjectEntry[]) => items,
                applySearch: (items: MobileProjectEntry[]) => items,
            },
            conversations: {},
            homeMode: true,
            hubView: 'repos',
            agentsHubShellActive: false,
            agentsHubInlineActive: false,
            composerHeaderUi: {
                resolveStickyComposerProject: () => activeProject,
                syncHeaderComposerSurfacePicker: () => undefined,
                updateStickyComposerFabLift: () => undefined,
            },
            stickyComposerContext: [],
            stickyComposerDraft: '',
            stickyComposerSurface: 'task',
            stickyComposerApprovalPolicyId: undefined,
            stickyComposerToolApprovalRules: undefined,
            preparedCwdByProjectId: new Map(),
            projectsService: { getProjectCwd: () => '/repo' },
            stickyComposerAgentsUi: {
                refreshStickyComposerAgents: () => undefined,
                resolveStickyComposerPinnedAgentId: () => 'claude',
                resolveStickyComposerDisplayedAgentId: () => 'claude',
                resolveStickyComposerAgentModel: () => undefined,
                isAgentNotInstalled: () => false,
            },
            stickyComposerWorkspaceUi: {
                takeComposerWorkspaceDeviceForSubmit: () => undefined,
                resolveComposerWorkspaceDestination: () => 'local',
            },
            stickyComposerContextUi: {
                hasPendingComposerAttachments: () => false,
                notifyPendingComposerAttachments: () => undefined,
            },
            stickyComposerSheetsUi: { closeStickyComposerSheets: () => undefined },
            stickyComposerColumnUi: {
                buildStickyComposerColumn: (next: ColumnOptions) => {
                    options = next;
                    return document.createElement('div');
                },
            },
            submitBackgroundAgentTask: submit,
            isProjectDetailView: () => false,
            updateNewFabVisibility: () => undefined,
            updateWorkingPillChrome: () => undefined,
            handleComposerContextItemRemoved: () => undefined,
        };
        ui = new MobileProjectsStickyComposerRenderUi(
            host as unknown as ConstructorParameters<typeof MobileProjectsStickyComposerRenderUi>[0],
        );
        ui.renderStickyComposer();
    });

    afterEach(() => {
        sinon.restore();
        window.sessionStorage.clear();
    });

    it('does not accept a draft while an attachment is pending or the selected computer is offline', () => {
        const accept = sinon.spy();
        const sent = { text: DRAFT, source: DRAFT };
        const notify = sinon.spy();
        host.stickyComposerContextUi = { hasPendingComposerAttachments: () => true, notifyPendingComposerAttachments: notify };
        options.onSubmitWithValidation!(DRAFT, sent, accept);
        expect(notify.calledOnce).to.equal(true);
        host.stickyComposerContextUi = { hasPendingComposerAttachments: () => false };
        host.stickyComposerWorkspaceUi = { takeComposerWorkspaceDeviceForSubmit: () => 'lost' };
        options.onSubmitWithValidation!(DRAFT, sent, accept);
        expect(accept.called).to.equal(false);
        expect(submit.called).to.equal(false);
    });

    it('restores attachments and their previews when the submit returns false', async () => {
        const file = attachment('file-1', 'blob:preview-1');
        const chip = plugin('jupyter@mkt');
        context().push(file, chip);
        await submitDraft();
        expect(context()).to.deep.equal([file, chip]);
        expect(context()[0].localPreviewSrc).to.equal('blob:preview-1');
        expect(revoke.calledWith('blob:preview-1')).to.equal(false);
        expect(window.sessionStorage.getItem(projectComposerDraftStorageKey(projectA.id))).to.equal(DRAFT);
    });

    it('restores attachments and their previews when the submit rejects', async () => {
        const file = attachment('file-2', 'blob:preview-2');
        context().push(file);
        submit.rejects(new Error('preflight failed'));
        await submitDraft();
        expect(context()).to.deep.equal([file]);
        expect(revoke.calledWith('blob:preview-2')).to.equal(false);
        expect(window.sessionStorage.getItem(projectComposerDraftStorageKey(projectA.id))).to.equal(DRAFT);
    });

    it('keeps context added while the submit was pending without duplicating restored entries', async () => {
        const file = attachment('file-3', 'blob:preview-3');
        const added = plugin('new@mkt');
        context().push(file);
        submit.callsFake(async () => {
            context().push(added);
            options.setDraft('new text');
            return false;
        });
        await submitDraft();
        expect(context()).to.deep.equal([file, added]);
        expect(options.getDraft()).to.equal('new text');
        expect(revoke.calledWith('blob:preview-3')).to.equal(false);
    });

    it('restores the original project draft without clobbering a project switched to meanwhile', async () => {
        const file = attachment('file-4', 'blob:preview-4');
        context().push(file);
        submit.callsFake(async () => {
            activeProject = projectB;
            window.sessionStorage.setItem(projectComposerDraftStorageKey(projectB.id), 'beta prompt');
            host.stickyComposerDraft = 'beta prompt';
            context().splice(0);
            return false;
        });
        await submitDraft();
        expect(window.sessionStorage.getItem(projectComposerDraftStorageKey(projectA.id))).to.equal(DRAFT);
        expect(window.sessionStorage.getItem(projectComposerDraftStorageKey(projectB.id))).to.equal('beta prompt');
        expect(host.stickyComposerDraft).to.equal('beta prompt');
        expect(context()).to.deep.equal([]);
        expect(revoke.calledWith('blob:preview-4')).to.equal(false);
        activeProject = projectA;
        ui.renderStickyComposer();
        expect(context()).to.deep.equal([file]);
    });

    it('revokes previews and clears submitted context only once the task starts', async () => {
        const file = attachment('file-5', 'blob:preview-5');
        const added = plugin('keep@mkt');
        context().push(file);
        submit.callsFake(async () => {
            context().push(added);
            return { id: 'task-1' };
        });
        await submitDraft();
        expect(context()).to.deep.equal([added]);
        expect(revoke.calledOnceWithExactly('blob:preview-5')).to.equal(true);
        expect(window.sessionStorage.getItem(projectComposerDraftStorageKey(projectA.id)) ?? '').to.equal('');
    });
});
