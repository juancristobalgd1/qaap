// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { JSDOM } from 'jsdom';
import type {
    QaapGithubPullRequestCheck,
    QaapGithubPullRequestSummary,
    QaapGithubPullRequestWriteRequest,
    QaapGithubRerunFailedJobsRequest,
} from '@theia/qaap-adapters/lib/common/qaap-github-api-types';
import {
    MobileProjectsPullRequestDetailUi,
    type MobileProjectsPullRequestDetailHost,
} from './mobile-projects-pull-request-detail-ui';

function makePullRequest(overrides: Partial<QaapGithubPullRequestSummary> = {}): QaapGithubPullRequestSummary {
    return {
        owner: 'juancristobalgd1',
        repo: 'qaap',
        number: 567,
        title: 'fix(preview): fix headless screenshots',
        author: 'juancristobalgd1',
        branch: 'fix/preview-launch-and-capture',
        base: 'master',
        state: 'open',
        draft: false,
        mergeable: true,
        adds: 42,
        dels: 10,
        files: 3,
        tests: 'passing',
        updatedAt: '2026-11-25T12:00:00.000Z',
        htmlUrl: 'https://github.com/juancristobalgd1/qaap/pull/567',
        description: 'Fixes `prepareHeadlessChromiumLaunchEnv()` in containers.',
        filesPreview: [],
        ...overrides,
    };
}

describe('MobileProjectsPullRequestDetailUi floating comment and review popover', () => {
    const savedGlobals = new Map<string, unknown>();
    let dom: JSDOM;
    let scroll: HTMLElement;
    let host: MobileProjectsPullRequestDetailHost;
    let ui: MobileProjectsPullRequestDetailUi;
    let written: QaapGithubPullRequestWriteRequest[];
    let refusal: string | undefined;
    const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

    beforeEach(() => {
        dom = new JSDOM('<!doctype html><html><body><div class="theia-mobile-projects-scroll"></div></body></html>');
        for (const key of ['window', 'document', 'Node', 'HTMLElement', 'HTMLAnchorElement', 'Event', 'KeyboardEvent'] as const) {
            savedGlobals.set(key, (globalThis as Record<string, unknown>)[key]);
            (globalThis as Record<string, unknown>)[key] = (dom.window as unknown as Record<string, unknown>)[key];
        }
        scroll = dom.window.document.querySelector('.theia-mobile-projects-scroll') as HTMLElement;
        written = [];
        refusal = undefined;
        host = {
            writePullRequest: async request => {
                written.push(request);
                if (refusal) {
                    throw new Error(refusal);
                }
            },
            pullRequestDetail: makePullRequest(),
            inboxPullRequests: [],
            inboxPullRequestsLoading: false,
            inboxPullRequestsLoaded: true,
            inboxGithubSignedIn: true,
            scroll,
            closePullRequestDetail: () => undefined,
            refreshInboxPullRequests: async () => undefined,
        };
        ui = new MobileProjectsPullRequestDetailUi(host);
    });

    afterEach(() => {
        ui.renderEmpty();
        for (const [key, value] of savedGlobals) {
            if (value === undefined) {
                delete (globalThis as Record<string, unknown>)[key];
            } else {
                (globalThis as Record<string, unknown>)[key] = value;
            }
        }
        dom.window.close();
    });

    it('renders a floating trigger button without the old fixed comment bar', () => {
        ui.render();
        expect(scroll.querySelector('.theia-mobile-work-hub-pull-request-comment-row')).to.equal(null);
        const fab = scroll.querySelector<HTMLButtonElement>('.qaap-pr-fab');
        expect(fab).to.not.equal(null);
        expect(fab?.getAttribute('aria-expanded')).to.equal('false');
        expect(scroll.querySelector('.qaap-pr-comment-popover')).to.equal(null);
    });

    it('opens the popover, enables submit live on input, and publishes the comment on GitHub', async () => {
        ui.render();
        scroll.querySelector<HTMLButtonElement>('.qaap-pr-fab')!.click();

        const popover = scroll.querySelector('.qaap-pr-comment-popover');
        expect(popover).to.not.equal(null);
        const textarea = popover!.querySelector<HTMLTextAreaElement>('.qaap-pr-popover-textarea')!;
        const submit = popover!.querySelector<HTMLButtonElement>('.qaap-pr-popover-submit')!;
        expect(submit.disabled).to.equal(true);

        textarea.value = 'Looks great!';
        textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        expect(submit.disabled).to.equal(false);

        submit.click();
        await settle();
        expect(written).to.deep.equal([{ owner: 'juancristobalgd1', repo: 'qaap', number: 567, body: 'Looks great!', action: 'comment' }]);
        expect(scroll.querySelector('.qaap-pr-comment-popover')).to.equal(null);

        ui.setActiveTab('timeline');
        ui.render();
        const bubbles = [...scroll.querySelectorAll('.qaap-pr-timeline-bubble')].map(el => el.textContent?.trim());
        expect(bubbles).to.include('Looks great!');
    });

    it('supports Review mode with verdict selection and approves without requiring body text', async () => {
        ui.render();
        scroll.querySelector<HTMLButtonElement>('.qaap-pr-fab')!.click();
        scroll.querySelector<HTMLButtonElement>('.qaap-pr-popover-tab[data-mode="review"]')!.click();

        const submit = scroll.querySelector<HTMLButtonElement>('.qaap-pr-popover-submit')!;
        expect(submit.disabled).to.equal(true);

        scroll.querySelector<HTMLButtonElement>('.qaap-pr-popover-verdict[data-verdict="approve"]')!.click();
        expect(submit.disabled).to.equal(false);

        submit.click();
        await settle();
        expect(written).to.deep.equal([{ owner: 'juancristobalgd1', repo: 'qaap', number: 567, body: '', action: 'review', verdict: 'approve' }]);
        expect(scroll.querySelector('.qaap-pr-comment-popover')).to.equal(null);

        ui.setActiveTab('timeline');
        ui.render();
        const lines = [...scroll.querySelectorAll('.qaap-pr-timeline-line')].map(el => el.textContent?.trim() ?? '');
        expect(lines.some(line => line.includes('approved these changes'))).to.equal(true);
    });

    it('closes on Escape while preserving the unsent draft and marks the FAB', () => {
        ui.render();
        scroll.querySelector<HTMLButtonElement>('.qaap-pr-fab')!.click();
        const textarea = scroll.querySelector<HTMLTextAreaElement>('.qaap-pr-popover-textarea')!;
        textarea.value = 'Draft note';
        textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

        dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
        expect(scroll.querySelector('.qaap-pr-comment-popover')).to.equal(null);
        const fab = scroll.querySelector<HTMLButtonElement>('.qaap-pr-fab')!;
        expect(fab.classList.contains('theia-mod-has-draft')).to.equal(true);

        fab.click();
        expect(scroll.querySelector<HTMLTextAreaElement>('.qaap-pr-popover-textarea')?.value).to.equal('Draft note');
    });

    it('hands its navigation row to the hub header, without a chat button (the floating dock opens the chat)', () => {
        ui.render();
        const topbar = ui.getTopbar();
        expect(scroll.querySelector('.qaap-pr-topbar')).to.equal(null);
        expect(topbar.querySelector('.qaap-pr-crumb-number')?.textContent).to.equal(`#${host.pullRequestDetail?.number}`);
        expect(topbar.querySelector('.qaap-pr-primary-action')).to.not.equal(null);
        expect(topbar.querySelector('.codicon-comment-discussion')).to.equal(null);

        host.pullRequestDetail = undefined;
        ui.render();
        expect(topbar.childElementCount).to.equal(0);
    });

    it('opens the floating comment popover from openChat() and resets state on PR switch', () => {
        ui.render();
        ui.openChat();
        expect(scroll.querySelector('.qaap-pr-comment-popover')).to.not.equal(null);

        host.pullRequestDetail = makePullRequest({ number: 568, title: 'Next PR' });
        ui.render();
        expect(scroll.querySelector('.qaap-pr-comment-popover')).to.equal(null);
    });

    describe('checks', () => {
        const checks: QaapGithubPullRequestSummary['checks'] = [
            { name: 'lint', status: 'completed', conclusion: 'success' },
            { name: 'e2e', status: 'in_progress', url: 'https://github.com/o/r/runs/1' },
            { name: 'windows', status: 'queued' },
            { name: 'unit', status: 'completed', conclusion: 'failure', outputTitle: '2 tests failed' },
            { name: 'macos', status: 'completed', conclusion: 'cancelled' },
            { name: 'docs', status: 'completed', conclusion: 'skipped' },
        ];
        const rows = (): string[] => [...scroll.querySelectorAll('.qaap-pr-check')].map(row =>
            `${row.querySelector('.qaap-pr-check-name')!.textContent}:${row.querySelector('.qaap-pr-check-state')!.textContent}`);

        it('tells queued from running, spins only what runs, and puts what needs a look first', () => {
            host.pullRequestDetail = makePullRequest({ tests: 'pending', checks });
            ui.render();
            expect(rows()).to.deep.equal(['macos:Cancelled', 'unit:Failed', 'e2e:Running', 'windows:Queued', 'lint:Passed', 'docs:Skipped']);
            const spinning = [...scroll.querySelectorAll('.qaap-pr-check .codicon-loading.codicon-modifier-spin')];
            expect(spinning.map(icon => icon.closest('.qaap-pr-check')!.querySelector('.qaap-pr-check-name')!.textContent)).to.deep.equal(['e2e']);
            expect(scroll.querySelector('.theia-mod-queued .qaap-pr-queued-ring')).to.not.equal(null);
            expect(scroll.querySelector('.qaap-pr-check-detail')?.textContent).to.equal('2 tests failed');
            expect(scroll.querySelector('.qaap-pr-checks-rollup')?.textContent).to.equal('2 failing · 1 running · 1 queued');
            expect(scroll.querySelector('.qaap-pr-checks-bar')?.getAttribute('aria-valuenow')).to.equal('4');
        });

        it('refreshes in place: nothing when nothing changed, and only the checks while someone writes', () => {
            host.pullRequestDetail = makePullRequest({ tests: 'pending', checks });
            ui.render();
            const page = scroll.querySelector('.qaap-pr');
            host.pullRequestDetail = makePullRequest({ tests: 'pending', checks });
            ui.refresh();
            expect(scroll.querySelector('.qaap-pr')).to.equal(page);

            ui.openChat();
            const textarea = scroll.querySelector<HTMLTextAreaElement>('.qaap-pr-popover-textarea')!;
            textarea.value = 'half a sentence';
            host.pullRequestDetail = makePullRequest({ tests: 'passing', checks: [checks![0]] });
            ui.refresh();
            expect(rows()).to.deep.equal(['lint:Passed']);
            expect(scroll.querySelector('.qaap-pr-popover-textarea')).to.equal(textarea);
            expect(textarea.value).to.equal('half a sentence');
        });

        it('shows the state of the pull request, and the description that arrives with its detail', () => {
            host.pullRequestDetail = makePullRequest({ description: undefined, partial: true });
            ui.render();
            expect(scroll.querySelector('.qaap-pr-state')?.textContent).to.equal('Open');
            host.pullRequestDetail = makePullRequest({ description: 'The real text', state: 'merged' });
            ui.refresh();
            expect(scroll.querySelector('.qaap-pr-state')?.textContent).to.equal('Merged');
            expect(scroll.querySelector('.theia-mobile-work-hub-pull-request-description-text')?.textContent).to.contain('The real text');
        });
    });

    describe('writing on GitHub', () => {
        const comment = (text: string): void => {
            ui.openChat();
            const textarea = scroll.querySelector<HTMLTextAreaElement>('.qaap-pr-popover-textarea')!;
            textarea.value = text;
            textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
            scroll.querySelector<HTMLButtonElement>('.qaap-pr-popover-submit')!.click();
        };
        const timeline = (): string[] => {
            ui.setActiveTab('timeline');
            ui.render();
            return [...scroll.querySelectorAll('.qaap-pr-timeline-bubble')].map(node => node.textContent!.trim());
        };

        it('keeps the text and shows the reason when GitHub refuses, and records nothing', async () => {
            refusal = 'Can not approve your own pull request';
            ui.render();
            comment('my text');
            await settle();
            expect(scroll.querySelector('.qaap-pr-popover-error')?.textContent).to.equal(refusal);
            expect(scroll.querySelector<HTMLTextAreaElement>('.qaap-pr-popover-textarea')?.value).to.equal('my text');
            expect(timeline()).to.deep.equal([]);
        });

        it('sends once while the first is on its way, and lists the comment once when GitHub lists it too', async () => {
            ui.render();
            comment('ping');
            scroll.querySelector<HTMLButtonElement>('.qaap-pr-popover-submit')!.click();
            await settle();
            expect(written).to.have.length(1);
            expect(timeline()).to.deep.equal(['ping']);
            host.pullRequestDetail = makePullRequest({ timeline: [{ kind: 'commented', actor: 'juancristobalgd1', text: 'ping', createdAt: new Date().toISOString() }] });
            expect(timeline()).to.deep.equal(['ping']);
        });

        const editButton = (): HTMLButtonElement => scroll.querySelector<HTMLButtonElement>('.qaap-pr-section-action')!;
        const editDescription = async (text: string): Promise<void> => {
            editButton().click();
            const editor = scroll.querySelector<HTMLTextAreaElement>('.theia-mobile-work-hub-pull-request-description-editor')!;
            editor.value = text;
            editor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
            editButton().click();
            await settle();
        };

        it('saves the description with the text it started from, and keeps the editor open when it is refused', async () => {
            ui.render();
            await editDescription('New text');
            expect(written).to.deep.equal([{
                owner: 'juancristobalgd1', repo: 'qaap', number: 567, action: 'description', body: 'New text', previousBody: host.pullRequestDetail!.description,
            }]);
            expect(scroll.querySelector('.theia-mobile-work-hub-pull-request-description-text')?.textContent).to.contain('New text');

            refusal = 'The description changed on GitHub meanwhile';
            await editDescription('Newer text');
            expect(scroll.querySelector<HTMLTextAreaElement>('.theia-mobile-work-hub-pull-request-description-editor')?.value).to.equal('Newer text');
            expect(scroll.querySelector('.theia-mobile-work-hub-pull-request-notice')?.textContent).to.equal(refusal);
        });

        it('keeps the text the edit started from when somebody changes the description meanwhile', async () => {
            const original = host.pullRequestDetail!.description;
            ui.render();
            editButton().click();
            const editor = scroll.querySelector<HTMLTextAreaElement>('.theia-mobile-work-hub-pull-request-description-editor')!;
            editor.value = 'Mine';
            editor.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
            host.pullRequestDetail = makePullRequest({ description: 'Theirs' });
            ui.refresh();
            editButton().click();
            await settle();
            expect(written).to.have.length(1);
            expect(written[0]).to.include({ body: 'Mine', previousBody: original });
        });

        it('never offers invented text as the description, nor an edit before the whole text arrived', () => {
            host.pullRequestDetail = makePullRequest({ description: undefined, partial: true });
            ui.render();
            expect(editButton().disabled).to.equal(true);
            host.pullRequestDetail = makePullRequest({ description: undefined });
            ui.refresh();
            expect(scroll.querySelector('.theia-mobile-work-hub-pull-request-description')?.textContent).to.equal('No description.');
            editButton().click();
            expect(scroll.querySelector<HTMLTextAreaElement>('.theia-mobile-work-hub-pull-request-description-editor')?.value).to.equal('');
        });
    });

    describe('failed Actions jobs: log and re-run', () => {
        const failedJob = (): QaapGithubPullRequestCheck => ({
            name: 'unit', status: 'completed', conclusion: 'failure',
            url: 'https://github.com/juancristobalgd1/qaap/actions/runs/5/job/77', workflowRunId: 5, jobId: 77,
        });

        it('offers the log of a failed Actions job, not a link, and shows the last lines once opened', async () => {
            const requested: number[] = [];
            host.readJobLog = async (_owner, _repo, jobId) => {
                requested.push(jobId);
                return { jobId, text: 'step 1\nERROR boom', lineCount: 2, truncated: true };
            };
            host.pullRequestDetail = makePullRequest({ tests: 'failing', checks: [failedJob()] });
            ui.render();
            expect(scroll.querySelector('.qaap-pr-check.theia-mod-failed')?.tagName).to.equal('DIV');
            expect(scroll.querySelector('.qaap-pr-check-log-toggle')?.textContent).to.equal('View log');

            scroll.querySelector<HTMLButtonElement>('.qaap-pr-check-log-toggle')!.click();
            await settle();

            expect(requested).to.deep.equal([77]);
            expect(scroll.querySelector('.qaap-pr-check-log')?.textContent).to.equal('step 1\nERROR boom');
            expect(scroll.querySelector('.qaap-pr-check-log-note')?.textContent).to.equal('Showing the last 2 lines.');
            expect(scroll.querySelector('.qaap-pr-check-log-toggle')?.textContent).to.equal('Hide log');
            expect(scroll.querySelector('.qaap-pr-check-log-link')?.getAttribute('href')).to.equal('https://github.com/juancristobalgd1/qaap/actions/runs/5/job/77');
        });

        it('says why a log could not be read, as an alert', async () => {
            host.readJobLog = async () => { throw new Error('GitHub no longer keeps this log.'); };
            host.pullRequestDetail = makePullRequest({ tests: 'failing', checks: [failedJob()] });
            ui.render();
            scroll.querySelector<HTMLButtonElement>('.qaap-pr-check-log-toggle')!.click();
            await settle();
            const failure = scroll.querySelector('.qaap-pr-check-log-error');
            expect(failure?.textContent).to.equal('GitHub no longer keeps this log.');
            expect(failure?.getAttribute('role')).to.equal('alert');
            expect(scroll.querySelector('.qaap-pr-check-log')).to.equal(null);
        });

        it('re-runs the failed jobs of the run once, then says it started; a check without a run has no re-run', async () => {
            const reruns: QaapGithubRerunFailedJobsRequest[] = [];
            host.rerunFailedJobs = async request => { reruns.push(request); };
            host.pullRequestDetail = makePullRequest({
                tests: 'failing',
                checks: [failedJob(), { name: 'legacy', status: 'completed', conclusion: 'failure', url: 'https://status.example/1' }],
            });
            ui.render();
            expect(scroll.querySelectorAll('.qaap-pr-check-rerun-button')).to.have.length(1);
            const button = scroll.querySelector<HTMLButtonElement>('.qaap-pr-check-rerun-button')!;
            expect(button.textContent).to.equal('Re-run failed jobs');

            button.click();
            expect(scroll.querySelector<HTMLButtonElement>('.qaap-pr-check-rerun-button')?.disabled).to.equal(true);
            await settle();

            expect(reruns).to.deep.equal([{ owner: 'juancristobalgd1', repo: 'qaap', runId: 5 }]);
            expect(scroll.querySelector('.qaap-pr-check-rerun-status')?.textContent).to.equal('Re-run started');
            expect(scroll.querySelector<HTMLButtonElement>('.qaap-pr-check-rerun-button')?.disabled).to.equal(false);
        });

        it('shows GitHub\'s reason when it refuses the re-run, and leaves the button usable', async () => {
            host.rerunFailedJobs = async () => { throw new Error('Workflow run is not in a re-runnable state'); };
            host.pullRequestDetail = makePullRequest({ tests: 'failing', checks: [failedJob()] });
            ui.render();
            scroll.querySelector<HTMLButtonElement>('.qaap-pr-check-rerun-button')!.click();
            await settle();
            const status = scroll.querySelector('.qaap-pr-check-rerun-status');
            expect(status?.textContent).to.equal('Could not re-run: Workflow run is not in a re-runnable state');
            expect(status?.classList.contains('qaap-pr-check-rerun-error')).to.equal(true);
            expect(scroll.querySelector<HTMLButtonElement>('.qaap-pr-check-rerun-button')?.disabled).to.equal(false);
        });
    });
});
