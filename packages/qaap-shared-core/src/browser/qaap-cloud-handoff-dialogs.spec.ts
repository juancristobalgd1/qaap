// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import {
    createQaapCloudHandoffPhoneContent,
    createQaapCloudHandoffPreviewContent,
    QAAP_CLOUD_HANDOFF_DIALOG_OVERLAY_CLASS,
    QaapCloudHandoffChoiceDialog,
    QaapCloudHandoffLargeFilesDialog,
    QaapCloudHandoffMoveDialog,
    QaapCloudHandoffPhoneDialog,
} from './qaap-cloud-handoff-dialogs';

disableImportJSDOM();

describe('Move to cloud confirmation contents', () => {

    useSuiteJSDOM();

    it('lists what is uploaded, what is left out, and that .env and key files never are', () => {
        const content = createQaapCloudHandoffPreviewContent({
            ok: true, repoIdentity: 'github:octo/repo', branch: 'feature/login', changedFiles: 4, unpushedCommits: 2, bytes: 3 * 1024 * 1024,
            excluded: ['.env', 'config/.env.local', 'id_rsa', 'a.pem', 'b.key', 'c.p12', 'credentials.json'], skipped: ['assets/video.mp4'],
        });
        const summary = Array.from(content.querySelectorAll('.qaap-cloud-handoff-dialog-summary li')).map(item => item.textContent);
        expect(summary).to.deep.equal([
            'Repository octo/repo · branch feature/login',
            '4 changed files (uncommitted changes travel as they are)',
            '2 commits not pushed to GitHub yet',
            'About 3 MB to upload',
        ]);
        const excluded = Array.from(content.querySelectorAll('.qaap-mod-excluded li')).map(item => item.textContent);
        expect(excluded).to.deep.equal(['.env', 'config/.env.local', 'id_rsa', 'a.pem', 'b.key', 'c.p12', '…and 1 more']);
        expect(Array.from(content.querySelectorAll('.qaap-mod-skipped li')).map(item => item.textContent)).to.deep.equal(['assets/video.mp4']);
        expect(content.querySelector('.qaap-cloud-handoff-dialog-note')?.textContent).to.contain('.env and key files');
    });

    it('omits empty sections and the commit line when nothing is unpushed', () => {
        const content = createQaapCloudHandoffPreviewContent({
            ok: true, repoIdentity: 'github:octo/repo', changedFiles: 0, unpushedCommits: 0, bytes: 0, excluded: [], skipped: [],
        });
        expect(Array.from(content.querySelectorAll('.qaap-cloud-handoff-dialog-summary li')).map(item => item.textContent)).to.deep.equal([
            'Repository octo/repo',
            '0 changed files (uncommitted changes travel as they are)',
            'About 0 B to upload',
        ]);
        expect(content.querySelector('.qaap-mod-excluded')).to.equal(null);
        expect(content.querySelector('.qaap-mod-skipped')).to.equal(null);
        expect(content.querySelector('.qaap-cloud-handoff-dialog-note')).to.not.equal(null);
    });

    it('uses the singular for one file and one commit', () => {
        const content = createQaapCloudHandoffPreviewContent({
            ok: true, repoIdentity: 'github:octo/repo', changedFiles: 1, unpushedCommits: 1, bytes: 10, excluded: [], skipped: [],
        });
        const summary = Array.from(content.querySelectorAll('.qaap-cloud-handoff-dialog-summary li')).map(item => item.textContent);
        expect(summary).to.include('1 changed file (uncommitted changes travel as they are)').and.to.include('1 commit not pushed to GitHub yet');
    });

    it('marks the overlay of every handoff dialog so it renders above the Work Hub and the open conversation', () => {
        const dialogs = [
            new QaapCloudHandoffMoveDialog({ ok: true, repoIdentity: 'github:octo/repo', changedFiles: 1, unpushedCommits: 0, bytes: 10, excluded: [], skipped: [] }),
            new QaapCloudHandoffChoiceDialog({ title: 'Link this computer to qaaq.dev', message: 'Link first', confirmLabel: 'Link to qaaq.dev' }),
            new QaapCloudHandoffPhoneDialog({ url: 'https://qaaq.dev/', onOpenBrowser: () => undefined, onCopyUrl: async () => undefined }),
        ];
        try {
            for (const dialog of dialogs) {
                expect(dialog.node.classList.contains('dialogOverlay')).to.equal(true);
                expect(dialog.node.classList.contains(QAAP_CLOUD_HANDOFF_DIALOG_OVERLAY_CLASS)).to.equal(true);
            }
        } finally {
            dialogs.forEach(dialog => dialog.dispose());
        }
    });

    it('lists the files the user left out as not in the cloud copy, and says unpushed commits arrive as changes', () => {
        const content = createQaapCloudHandoffPreviewContent({
            ok: true, repoIdentity: 'github:octo/repo', branch: 'main', changedFiles: 4, unpushedCommits: 2, bytes: 2048,
            excluded: [], skipped: [], omitted: ['Downloads/app.dmg', 'anim.gif'], commitsAsChanges: true,
        });
        const omitted = content.querySelector('.qaap-mod-omitted')!;
        expect(omitted.textContent).to.contain('Won\'t be in the cloud copy').and.to.contain('Downloads/app.dmg').and.to.contain('anim.gif');
        expect(content.textContent).to.contain('unpushed commits arrive as uncommitted changes');
        expect(content.textContent).to.not.contain('2 commits not pushed');
    });

    it('"Some files are too large to move" lists sizes and the limit, with Move without / Ask the agent / Cancel', () => {
        const MB = 1024 * 1024;
        const dialog = new QaapCloudHandoffLargeFilesDialog([{ path: 'Downloads/app.dmg', bytes: 180 * MB }, { path: 'anim.gif', bytes: 7.5 * MB }], 5 * MB, true);
        try {
            expect(dialog.node.classList.contains(QAAP_CLOUD_HANDOFF_DIALOG_OVERLAY_CLASS)).to.equal(true);
            const items = [...dialog.node.querySelectorAll('.qaap-mod-too-large li')].map(item => item.textContent);
            expect(items).to.deep.equal(['Downloads/app.dmg (180 MB)', 'anim.gif (7.5 MB)']);
            expect(dialog.node.textContent).to.contain('over the 5 MB per-file limit');
            const buttons = [...dialog.node.querySelectorAll('button.theia-button')].map(button => button.textContent);
            expect(buttons).to.deep.equal(['Cancel', 'Ask the agent to remove them', 'Move without these files']);
            dialog.pick('ask-agent');
            expect(dialog.value).to.equal('ask-agent');
        } finally {
            dialog.dispose();
        }
        const noAgent = new QaapCloudHandoffLargeFilesDialog([{ path: 'a.bin', bytes: 6 * 1024 * 1024 }], 5 * 1024 * 1024, false);
        try {
            expect(noAgent.node.querySelector('.qaap-cloud-handoff-ask-agent')).to.equal(null);
        } finally {
            noAgent.dispose();
        }
    });

    it('renders "Remember for this project" as a native checkbox with its label next to it (not a stretched theia-input)', () => {
        const dialog = new QaapCloudHandoffMoveDialog({
            ok: true, repoIdentity: 'github:octo/repo', changedFiles: 1, unpushedCommits: 0, bytes: 10, excluded: [], skipped: [],
        });
        try {
            const label = dialog.node.querySelector('label.qaap-cloud-handoff-dialog-remember')!;
            const input = label.querySelector('input')!;
            expect(input.type).to.equal('checkbox');
            expect(input.classList.contains('theia-input')).to.equal(false);
            expect(input.classList.contains('qaap-cloud-handoff-dialog-remember-input')).to.equal(true);
            expect(label.firstElementChild).to.equal(input);
            expect(label.lastElementChild?.textContent).to.equal('Remember for this project');
            expect(dialog.value).to.equal(undefined);
        } finally {
            dialog.dispose();
        }
    });

    it('Continue on phone shows a QR of the deep link, the link itself, Copy link and Open in browser', async () => {
        const url = 'https://qaaq.dev/?qaap_conversation=conv-123';
        const calls: string[] = [];
        const root = createQaapCloudHandoffPhoneContent({
            url,
            onOpenBrowser: () => calls.push('open'),
            onCopyUrl: () => { calls.push('copy'); },
        });
        const svg = root.querySelector('.qaap-cloud-handoff-phone-qr svg');
        expect(svg).to.not.equal(null);
        expect(svg!.getAttribute('aria-label')).to.contain('QR code');
        expect(root.querySelector('.qaap-cloud-handoff-phone-url')!.textContent).to.equal(url);
        const copy = root.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-phone-copy')!;
        copy.click();
        await Promise.resolve();
        await Promise.resolve();
        expect(copy.textContent).to.equal('Copied');
        root.querySelector<HTMLButtonElement>('.qaap-cloud-handoff-phone-open')!.click();
        expect(calls).to.deep.equal(['copy', 'open']);
    });
});
