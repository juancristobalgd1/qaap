// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports
// so no suite depends on another spec file leaving jsdom behind.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { writeStoredAgent, type QaapAgentTaskAgentOption } from '@theia/qaap-shared-core/lib/common/qaap-agent-task-client';
import type { MobileProjectEntry } from '@theia/qaap-shared-core/lib/browser/mobile-projects-types';
import {
    MobileProjectsStickyComposerAgentsUi,
    composerAgentCatalogSignature,
    type MobileProjectsStickyComposerAgentsHost,
} from './mobile-projects-sticky-composer-agents-ui';
import type { ComposerAgentPickerChrome } from './mobile-projects-sticky-composer-sheets-ui';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';

disableImportJSDOM();

describe('MobileProjectsStickyComposerAgentsUi', () => {

    useSuiteJSDOM();

    const project: MobileProjectEntry = {
        id: 'project',
        name: 'Project',
        color: '#8EB5DC',
        branch: 'main',
        status: 'idle',
        task: '',
        progress: 0,
        agents: [],
        lastActive: 'now',
        tokens: '0',
        cost: '$0',
        pinned: false,
        isCurrent: true,
    };

    function createHost(stickyComposerPinnedAgentId?: string): MobileProjectsStickyComposerAgentsHost {
        return {
            stickyComposerPinnedAgentId,
            stickyComposerBackendAgents: [{ id: 'copilot', label: 'Copilot CLI', available: true }],
            stickyComposerQaiqModels: [],
            preparedCwdByProjectId: new Map(),
            projectsService: {
                getProjectCwd: () => '/workspace/project',
            } as unknown as MobileProjectsStickyComposerAgentsHost['projectsService'],
            stickyComposerRenderUi: {} as MobileProjectsStickyComposerAgentsHost['stickyComposerRenderUi'],
            loadBackendAgentSnapshot: async () => ({
                agents: [],
                agentConfigured: false,
                qaiqInstalled: false,
                qaiqModels: [],
            }),
            resolveConversationAgentLabel: () => 'Copilot CLI',
            projectRowsUi: {} as MobileProjectsStickyComposerAgentsHost['projectRowsUi'],
        };
    }

    beforeEach(() => {
        window.localStorage.clear();
        // The tab's remembered catalog must not leak between cases.
        window.sessionStorage.clear();
    });

    describe('default selection with a signed-in subscription CLI', () => {
        const codexModel = { provider: 'openai' as const, vendor: 'codex', modelId: 'gpt-6-luna' };
        const bigPickle = { provider: 'openai' as const, vendor: 'opencode', modelId: 'opencode/big-pickle' };

        /** Codex has no free model: it only yields one when the composer allows a subscription default. */
        class CatalogStubUi extends MobileProjectsStickyComposerAgentsUi {
            readonly asked: string[] = [];
            override async ensureStickyComposerAgentModel(
                agentId: string,
                _cwd: string | undefined,
                _preferred?: readonly unknown[],
                options?: { readonly connectedSubscription?: boolean },
            ): Promise<typeof codexModel | undefined> {
                this.asked.push(`${agentId}:${options?.connectedSubscription ? 'subscription' : 'free-only'}`);
                if (agentId === 'codex') {
                    return options?.connectedSubscription ? codexModel : undefined;
                }
                return agentId === 'opencode' ? bigPickle : undefined;
            }
        }

        const agents = (codexState: 'connected' | 'disconnected' | 'unknown'): { id: string; label: string; available: boolean; connectionState: typeof codexState }[] => [
            { id: 'codex', label: 'Codex', available: true, connectionState: codexState },
            { id: 'opencode', label: 'OpenCode', available: true, connectionState: 'disconnected' },
        ];

        it('keeps a connected Codex with its own model instead of handing the composer to OpenCode', async () => {
            const ui = new CatalogStubUi(createHost());
            const selection = await ui.ensureStickyComposerAgentSelection('codex', agents('connected'), '/workspace/project');
            expect(selection).to.deep.equal({ agentId: 'codex', model: codexModel });
            expect(ui.asked).to.deep.equal(['codex:subscription']);
        });

        it('still falls back to a free harness when Codex is not signed in', async () => {
            for (const state of ['disconnected', 'unknown'] as const) {
                const ui = new CatalogStubUi(createHost());
                const selection = await ui.ensureStickyComposerAgentSelection('codex', agents(state), '/workspace/project');
                expect(selection, state).to.deep.equal({ agentId: 'opencode', model: bigPickle });
                expect(ui.asked, state).to.deep.equal(['codex:free-only', 'opencode:free-only']);
            }
        });

        it('never pulls a fallback candidate onto a paid subscription model', async () => {
            const ui = new CatalogStubUi(createHost());
            const selection = await ui.ensureStickyComposerAgentSelection('opencode', agents('connected'), '/workspace/project');
            expect(selection).to.deep.equal({ agentId: 'opencode', model: bigPickle });
            expect(ui.asked).to.deep.equal(['opencode:free-only']);
        });
    });

    it('keeps an explicit shell selection when the VPS catalog contains coding agents', () => {
        const ui = new MobileProjectsStickyComposerAgentsUi(createHost('shell'));

        expect(ui.resolveStickyComposerPinnedAgentId(project)).to.equal('shell');
    });

    it('submits the agent the chip shows even when the catalog would reconcile it to another one', () => {
        // The catalog only lists Copilot, but the user pinned Pi: the chip names Pi, so the submit sends Pi.
        const ui = new MobileProjectsStickyComposerAgentsUi(createHost('pi'));

        expect(ui.resolveStickyComposerDisplayedAgentId(project)).to.equal('pi');
        expect(ui.resolveStickyComposerAgentLabel(project)).to.equal('@pi');
    });

    it('falls back to the reconciled pinned agent when nothing is chosen', () => {
        const ui = new MobileProjectsStickyComposerAgentsUi(createHost());

        expect(ui.resolveStickyComposerDisplayedAgentId(project)).to.equal(ui.resolveStickyComposerPinnedAgentId(project));
    });

    it('keeps a stored shell fallback actionable while the catalog is warming', () => {
        writeStoredAgent('/workspace/project', 'shell');
        const ui = new MobileProjectsStickyComposerAgentsUi(createHost());

        expect(ui.resolveStickyComposerPinnedAgentId(project)).to.equal('shell');
    });

    it('keeps the visible shell fallback stable until a coding agent is explicitly selected', () => {
        const ui = new MobileProjectsStickyComposerAgentsUi(createHost());

        expect(ui.resolveStickyComposerPinnedAgentId(project)).to.equal('shell');
    });

    it('reads the quota from the catalog its own composer refreshes', () => {
        const agent = (id: string, limitResetAt?: number): QaapAgentTaskAgentOption =>
            ({ id, label: id, available: true, session: 'signed-in', connectionState: 'connected', limitResetAt }) as QaapAgentTaskAgentOption;
        const later = Date.now() + 60_000;
        const host = createHost();
        host.stickyComposerBackendAgents = [agent('claude'), agent('codex')];
        host.transcriptComposerBackendAgents = [agent('claude', later), agent('codex')];
        const ui = new MobileProjectsStickyComposerAgentsUi(host);

        expect(ui.resolveAgentQuotaPause('claude')).to.equal(undefined);
        expect(ui.resolveAgentQuotaPause('claude', true)).to.deep.include({ until: later });
        expect(ui.resolveAgentQuotaPause('claude', true)?.alternative?.agentId).to.equal('codex');
        // A catalog that only gained or lost a limit repaints the composer.
        expect(composerAgentCatalogSignature([agent('claude')])).not.to.equal(composerAgentCatalogSignature([agent('claude', later)]));
    });

    describe('agent label while the catalog warms', () => {

        function createWarmingHost(): { host: MobileProjectsStickyComposerAgentsHost; renders: () => number } {
            let renderCount = 0;
            const host = createHost();
            host.stickyComposerBackendAgents = [];
            host.stickyComposerRenderUi = {
                renderStickyComposer: () => { renderCount += 1; },
            } as unknown as MobileProjectsStickyComposerAgentsHost['stickyComposerRenderUi'];
            return { host, renders: () => renderCount };
        }

        it('does not flash @shell before the first catalog answer', () => {
            const { host } = createWarmingHost();
            const ui = new MobileProjectsStickyComposerAgentsUi(host);

            expect(ui.resolveStickyComposerAgentLabel(project)).to.equal('Agent');
            // Submit keeps the actionable shell fallback; only the visible label is neutral.
            expect(ui.resolveStickyComposerPinnedAgentId(project)).to.equal('shell');
        });

        it('shows @shell and repaints once the catalog settles without a coding agent', async () => {
            const { host, renders } = createWarmingHost();
            const ui = new MobileProjectsStickyComposerAgentsUi(host);

            await ui.refreshStickyComposerAgents(project);

            expect(ui.resolveStickyComposerAgentLabel(project)).to.equal('@shell');
            expect(renders()).to.equal(1);
            await ui.refreshStickyComposerAgents(project);
            expect(renders()).to.equal(1);
        });

        it('shows an explicit stored shell choice immediately', () => {
            writeStoredAgent('/workspace/project', 'shell');
            const { host } = createWarmingHost();
            const ui = new MobileProjectsStickyComposerAgentsUi(host);

            expect(ui.resolveStickyComposerAgentLabel(project)).to.equal('@shell');
        });
    });

    it('asks the backend again on a forced ensure inside the throttle window, without forcing a re-probe of every harness', async () => {
        const requests: ({ readonly forceRefresh?: boolean } | undefined)[] = [];
        const host = createHost();
        host.stickyComposerRenderUi = {
            renderStickyComposer: () => undefined,
        } as unknown as MobileProjectsStickyComposerAgentsHost['stickyComposerRenderUi'];
        host.loadBackendAgentSnapshot = async options => {
            requests.push(options);
            return {
                agents: [{ id: 'copilot', label: 'Copilot CLI', available: true }],
                agentConfigured: false,
                qaiqInstalled: false,
                qaiqModels: [],
            };
        };
        const ui = new MobileProjectsStickyComposerAgentsUi(host);

        // The first refresh is not throttled and loads the catalog without a forced refresh.
        await ui.refreshStickyComposerAgents(project);
        // A forced ensure right after lands inside the 10 s window, yet must still reach the backend.
        await ui.ensureStickyComposerAgentsLoaded(project, { force: true });

        expect(requests).to.have.length(2);
        expect(requests[0]?.forceRefresh).to.not.equal(true);
        // Was `true`: every picker open re-detected every CLI and re-probed all harnesses (an 8 s stall on staging).
        expect(requests[1]?.forceRefresh).to.not.equal(true);
    });

    it('flags only signed-out harnesses as disconnected, not ones still being probed', () => {
        const host = createHost();
        host.stickyComposerBackendAgents = [
            { id: 'codex', label: 'Codex', available: true, connectionState: 'connected' },
            { id: 'opencode', label: 'OpenCode', available: false, connectionState: 'disconnected', session: 'signed-out' },
            { id: 'claude', label: 'Claude Code', available: true, connectionState: 'unknown', session: 'checking' },
            { id: 'codex-hosted', label: 'Codex', available: true, connectionState: 'disconnected', session: 'signed-out' },
        ];
        const ui = new MobileProjectsStickyComposerAgentsUi(host);

        // Signed out but still runnable (hosted on Pro/Team): no Connect cue.
        expect(ui.isAgentDisconnected('codex-hosted')).to.equal(false);
        expect(ui.isAgentDisconnected('OpenCode')).to.equal(true);
        expect(ui.isAgentDisconnected('codex')).to.equal(false);
        expect(ui.isAgentDisconnected('claude')).to.equal(false);
        expect(ui.isAgentDisconnected('missing')).to.equal(false);
    });

    it('detects an uninstalled harness even when every installed harness is signed out', () => {
        const host = createHost();
        host.stickyComposerBackendAgents = [
            { id: 'claude', label: 'Claude Code', available: false, connectionState: 'disconnected', session: 'signed-out' },
            { id: 'codex', label: 'Codex', available: false, connectionState: 'disconnected', session: 'signed-out' },
            { id: 'opencode', label: 'OpenCode', available: false },
        ];
        const ui = new MobileProjectsStickyComposerAgentsUi(host);

        expect(ui.isAgentNotInstalled('opencode')).to.equal(true);
        expect(ui.isAgentDisconnected('opencode')).to.equal(true);
        expect(ui.isAgentNotInstalled('claude')).to.equal(false);
        expect(ui.isAgentNotInstalled('codex')).to.equal(false);

        // Before the backend answers (only placeholders with no session or connectionState), nothing is flagged.
        host.stickyComposerBackendAgents = [
            { id: 'claude', label: 'Claude Code', available: false },
            { id: 'opencode', label: 'OpenCode', available: false },
        ];
        expect(ui.isAgentNotInstalled('opencode')).to.equal(false);

        // On the Agents Hub shell, the backend catalog lives in transcriptComposerBackendAgents while sticky is empty.
        host.stickyComposerBackendAgents = [];
        host.transcriptComposerBackendAgents = [
            { id: 'claude', label: 'Claude Code', available: false, connectionState: 'disconnected', session: 'signed-out' },
            { id: 'opencode', label: 'OpenCode', available: false },
        ];
        expect(ui.isAgentNotInstalled('opencode')).to.equal(true);
        expect(ui.isAgentDisconnected('opencode')).to.equal(true);
        expect(ui.isAgentDisconnected('claude')).to.equal(true);
    });

    it('resolves chip labels from catalogs seen by the picker or the QAIQ workspace list', () => {
        const host = createHost();
        host.stickyComposerQaiqModels = [{ provider: 'openai', vendor: 'openai', modelId: 'gpt-byok', label: 'GPT BYOK' }];
        const ui = new MobileProjectsStickyComposerAgentsUi(host);

        expect(ui.resolveModelLabel('gpt-5.1-codex')).to.equal(undefined);
        ui.rememberModelLabels([{ provider: 'openai', vendor: 'codex', modelId: 'gpt-5.1-codex', label: 'GPT-5.1 Codex' }]);
        expect(ui.resolveModelLabel('gpt-5.1-codex')).to.equal('GPT-5.1 Codex');
        expect(ui.resolveModelLabel('gpt-byok')).to.equal('GPT BYOK');
    });

    it('recognizes a harness as connected after the backend catalog refreshes', () => {
        const host = createHost();
        host.stickyComposerBackendAgents = [
            { id: 'Codex', label: 'Codex', available: true, connectionState: 'connected' },
            { id: 'opencode', label: 'OpenCode', available: false, connectionState: 'disconnected' },
        ];
        const ui = new MobileProjectsStickyComposerAgentsUi(host);

        expect(ui.isAgentConnected('codex')).to.equal(true);
        expect(ui.isAgentConnected('opencode')).to.equal(false);
        expect(ui.isAgentConnected('missing')).to.equal(false);
    });

    it('treats a harness whose probe has not answered after a restart as not signed out, but a signed-out one as signed out', () => {
        const host = createHost();
        host.stickyComposerBackendAgents = [
            { id: 'pi', label: 'Pi', available: true, connectionState: 'unknown', session: 'unknown' },
            { id: 'claude', label: 'Claude Code', available: true, connectionState: 'connected', session: 'signed-in' },
            { id: 'opencode', label: 'OpenCode', available: false, connectionState: 'disconnected', session: 'signed-out' },
        ];
        const ui = new MobileProjectsStickyComposerAgentsUi(host);

        expect(ui.isAgentConnected('pi')).to.equal(false);
        expect(ui.isAgentNotSignedOut('pi')).to.equal(true);
        expect(ui.isAgentNotSignedOut('claude')).to.equal(true);
        expect(ui.isAgentNotSignedOut('opencode')).to.equal(false);
    });

    it('does not report a harness whose auth probe has not answered yet as connected', () => {
        const host = createHost();
        // `/all?refresh=1` answers with `unknown` while `claude auth status` is still running.
        host.stickyComposerBackendAgents = [
            { id: 'claude', label: 'Claude Code', available: true, connectionState: 'unknown' },
            { id: 'grok', label: 'Grok Build', available: true },
        ];
        const ui = new MobileProjectsStickyComposerAgentsUi(host);

        expect(ui.isAgentConnected('claude')).to.equal(false);
        expect(ui.isAgentConnected('grok')).to.equal(false);
    });

    describe('loadComposerAgentPickerCatalog', () => {
        type PickerAgents = readonly { readonly id: string; readonly available?: boolean }[];

        function createChrome(): ComposerAgentPickerChrome {
            return {
                list: document.createElement('div'),
                header: document.createElement('div'),
            } as unknown as ComposerAgentPickerChrome;
        }

        const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

        it('paints the cached catalog before the backend answers and skips an unchanged refresh', async () => {
            const ui = new MobileProjectsStickyComposerAgentsUi(createHost());
            const renders: PickerAgents[] = [];
            let finishLoad: (agents: PickerAgents) => void = () => undefined;
            const cached = [{ id: 'codex', label: 'Codex', available: true }];
            ui.loadComposerAgentPickerCatalog(createChrome(), {
                cached,
                load: () => new Promise(resolve => { finishLoad = resolve as (agents: PickerAgents) => void; }),
                isCurrent: () => true,
                render: agents => renders.push(agents),
                onError: () => expect.fail('cached catalog must not show the error state'),
            });

            expect(renders).to.have.length(1);
            expect(renders[0].map(agent => agent.id)).to.include('codex');
            finishLoad(ui.getComposerAgentPickerAgents(cached));
            await flush();
            expect(renders).to.have.length(1);
        });

        it('repaints a changed catalog unless the user drilled into a model list', async () => {
            const cached = [{ id: 'codex', label: 'Codex', available: true }];
            const refreshed = [{ id: 'codex', label: 'Codex', available: false, connectionState: 'disconnected' as const }];
            for (const drilledDown of [false, true]) {
                const ui = new MobileProjectsStickyComposerAgentsUi(createHost());
                const chrome = createChrome();
                const renders: PickerAgents[] = [];
                ui.loadComposerAgentPickerCatalog(chrome, {
                    cached,
                    load: async () => {
                        chrome.header.classList.toggle('theia-mod-drilldown', drilledDown);
                        return ui.getComposerAgentPickerAgents(refreshed);
                    },
                    isCurrent: () => true,
                    render: agents => renders.push(agents),
                    onError: () => undefined,
                });
                await flush();
                expect(renders, String(drilledDown)).to.have.length(drilledDown ? 1 : 2);
            }
        });

        it('shows the skeleton without a cache and the retry state only when nothing is painted', async () => {
            const ui = new MobileProjectsStickyComposerAgentsUi(createHost());
            const chrome = createChrome();
            const renders: PickerAgents[] = [];
            let errors = 0;
            ui.loadComposerAgentPickerCatalog(chrome, {
                cached: [],
                load: () => Promise.reject(new Error('offline')),
                isCurrent: () => true,
                render: agents => renders.push(agents),
                onError: () => { errors++; },
            });
            expect(chrome.list.childElementCount).to.be.greaterThan(0);
            await flush();
            expect(renders).to.have.length(0);
            expect(errors).to.equal(1);

            ui.loadComposerAgentPickerCatalog(createChrome(), {
                cached: [{ id: 'codex', label: 'Codex', available: true }],
                load: () => Promise.reject(new Error('offline')),
                isCurrent: () => true,
                render: agents => renders.push(agents),
                onError: () => { errors++; },
            });
            await flush();
            expect(renders).to.have.length(1);
            expect(errors).to.equal(1);
        });
    });
});
