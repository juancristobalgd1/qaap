// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    collectTrustedBootstrapPreviewPorts,
    ensureTranscriptDevPreview,
    extractDevPreviewPortFromUrl,
} from '@theia/qaap-shared-core/lib/browser/qaap-transcript-preview-bootstrap';
import type { QaapProjectBootstrapService } from '@theia/qaap-shared-core/lib/browser/qaap-project-bootstrap-service';
import type { QaapAgentConversationDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';

describe('qaap-transcript-preview-bootstrap', () => {
    it('extractDevPreviewPortFromUrl reads qaap-dev proxy paths', () => {
        expect(extractDevPreviewPortFromUrl('http://localhost:3000/qaap-dev/5173/')).to.equal(5173);
        expect(extractDevPreviewPortFromUrl('http://localhost:3000/qaap-dev/5184/app')).to.equal(5184);
    });

    it('extractDevPreviewPortFromUrl reads direct localhost URLs', () => {
        expect(extractDevPreviewPortFromUrl('http://localhost:5173/')).to.equal(5173);
        expect(extractDevPreviewPortFromUrl('http://127.0.0.1:3001')).to.equal(3001);
    });

    it('extractDevPreviewPortFromUrl does not treat identity proxy URLs as the IDE port', () => {
        // Regression: `/qaap-preview/<id>/` is served on the Work Hub origin (`:3000`). Parsing
        // that host port as the app made Preview probe Theia and stay on the empty overlay.
        expect(extractDevPreviewPortFromUrl(
            'http://localhost:3000/qaap-preview/u-dev-w-file-hom-p-file-hom-x-deef6807-0o8ryxb0u0gn8s/',
        )).to.equal(undefined);
        expect(extractDevPreviewPortFromUrl(
            'http://127.0.0.1:3000/qaap-preview/u-alice-w-file-wor-p-file-wor-x-11111111-abcdefgh/app',
        )).to.equal(undefined);
    });

    it('only probes ports tied to the current workspace bootstrap history', () => {
        expect(collectTrustedBootstrapPreviewPorts({
            previewUrl: 'http://localhost:3000/qaap-dev/5180/',
            lastPort: 5179,
            activePort: 5180,
        })).to.deep.equal([5180, 5179]);
        expect(collectTrustedBootstrapPreviewPorts({})).to.deep.equal([]);
    });

    it('never falls back to the current workspace when an explicit project root yields no descriptor', async () => {
        // Regression guard for the cross-project previewUrl poisoning: with workspace A open and a
        // transcript of project B whose root is unrunnable, the old code refreshed from the CURRENT
        // workspace and returned project A's preview URL as project B's.
        const calls: string[] = [];
        const bootstrap = {
            refreshFromProjectRoot: async (root: string, projectId: string): Promise<void> => {
                calls.push(`root:${root}:${projectId}`);
            },
            refreshFromCurrentWorkspace: async (): Promise<void> => {
                calls.push('current-workspace');
            },
            getStateSnapshot: () => ({ descriptor: undefined }),
        } as unknown as QaapProjectBootstrapService;

        const result = await ensureTranscriptDevPreview(bootstrap, {
            projectId: 'github:owner/project-b',
            workspaceRoot: '/workspace/repos/users/owner/owner/project-b',
            skipConversationPortProbe: true,
        });

        expect(result).to.equal(undefined);
        expect(calls).to.deep.equal(['root:/workspace/repos/users/owner/owner/project-b:github:owner/project-b']);
    });

    it('reuses this conversation\'s current live preview before starting another server', async () => {
        const previewUrl = 'http://localhost:3000/qaap-preview/preview-current/';
        const originalFetch = globalThis.fetch;
        const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
        const calls: string[] = [];
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: { location: { origin: 'http://localhost:3000' } },
        });
        globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
            calls.push(String(input));
            return {
                ok: true,
                json: async () => ({
                    ready: true,
                    previewUrl,
                    previewId: 'preview-current',
                    projectId: 'project-id',
                    workspaceId: '/workspace/project',
                    processId: 'process-current',
                    port: 3001,
                    conversationId: 'conversation-a',
                }),
            } as Response;
        }) as typeof fetch;
        const bootstrapCalls: string[] = [];
        const bootstrap = {
            refreshFromProjectRoot: async (root: string, projectId: string): Promise<void> => {
                bootstrapCalls.push(`root:${root}:${projectId}`);
            },
            bindPreviewConversation: (conversationId: string): string => {
                bootstrapCalls.push(`conversation:${conversationId}`);
                return conversationId;
            },
            adoptSupersedingPreviewClaim: (current: { previewId?: string }): boolean => {
                bootstrapCalls.push(`adopt:${current.previewId}`);
                return true;
            },
        } as unknown as QaapProjectBootstrapService;

        try {
            const result = await ensureTranscriptDevPreview(bootstrap, {
                conversationId: 'conversation-a',
                projectId: 'project-id',
                workspaceRoot: '/workspace/project',
                skipConversationPortProbe: true,
            });

            expect(result).to.equal(previewUrl);
            expect(bootstrapCalls).to.deep.equal([
                'root:/workspace/project:project-id',
                'conversation:conversation-a',
                'adopt:preview-current',
            ]);
            expect(calls).to.have.length(1);
            const request = new URL(calls[0]);
            expect(request.searchParams.getAll('projectId')).to.deep.equal(['project-id', '/workspace/project']);
            expect(request.searchParams.get('conversationId')).to.equal('conversation-a');
        } finally {
            globalThis.fetch = originalFetch;
            if (originalWindow) {
                Object.defineProperty(globalThis, 'window', originalWindow);
            } else {
                Reflect.deleteProperty(globalThis, 'window');
            }
        }
    });

    it('runs the preview of an isolated thread from its own worktree and finds the claim under that root', async () => {
        const worktree = '/tmp/qaap-worktrees/alice/e895ac21';
        const worktreeUri = 'file:///tmp/qaap-worktrees/alice/e895ac21';
        const originalFetch = globalThis.fetch;
        const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
        const calls: string[] = [];
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: { location: { origin: 'http://localhost:3000' } },
        });
        globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
            calls.push(String(input));
            return {
                ok: true,
                json: async () => ({
                    ready: true,
                    previewUrl: 'http://localhost:3000/qaap-preview/preview-thread-b/',
                    previewId: 'preview-thread-b',
                    projectId: worktreeUri,
                    conversationId: 'thread-b',
                }),
            } as Response;
        }) as typeof fetch;
        const roots: string[] = [];
        const bootstrap = {
            descriptor: { rootUri: { toString: () => worktreeUri } },
            refreshFromProjectRoot: async (root: string): Promise<void> => {
                roots.push(root);
            },
            bindPreviewConversation: (conversationId: string): string => conversationId,
            adoptSupersedingPreviewClaim: (): boolean => true,
        } as unknown as QaapProjectBootstrapService;

        try {
            const result = await ensureTranscriptDevPreview(bootstrap, {
                conversation: {
                    id: 'thread-b',
                    cwd: worktree,
                    parallelBaseCwd: '/workspace/project',
                    worktreeBranch: 'qaap/e895ac21',
                    messages: [],
                } as unknown as QaapAgentConversationDTO,
                skipConversationPortProbe: true,
            });

            expect(result).to.equal('http://localhost:3000/qaap-preview/preview-thread-b/');
            expect(roots).to.deep.equal([worktree]);
            const request = new URL(calls[0]);
            expect(request.searchParams.getAll('projectId')).to.deep.equal([worktree, worktreeUri]);
            expect(request.searchParams.get('conversationId')).to.equal('thread-b');
        } finally {
            globalThis.fetch = originalFetch;
            if (originalWindow) {
                Object.defineProperty(globalThis, 'window', originalWindow);
            } else {
                Reflect.deleteProperty(globalThis, 'window');
            }
        }
    });

    it('never queries the main hub projectId when looking up a moved-to-cloud handoff worktree preview', async () => {
        const worktree = '/tmp/qaap-worktrees/alice/handoff-dominiq';
        const worktreeUri = 'file:///tmp/qaap-worktrees/alice/handoff-dominiq';
        const originalFetch = globalThis.fetch;
        const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
        const calls: string[] = [];
        const refreshCalls: Array<{ root: string; projectId: string }> = [];
        Object.defineProperty(globalThis, 'window', {
            configurable: true,
            value: { location: { origin: 'https://qaap.example' } },
        });
        globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
            calls.push(String(input));
            return {
                ok: true,
                json: async () => ({
                    ready: true,
                    previewUrl: 'https://qaap.example/qaap-preview/preview-handoff/',
                    previewId: 'preview-handoff',
                    projectId: worktreeUri,
                    conversationId: 'handoff-conv',
                }),
            } as Response;
        }) as typeof fetch;
        const bootstrap = {
            descriptor: { rootUri: { toString: () => worktreeUri } },
            refreshFromProjectRoot: async (root: string, projectId: string): Promise<void> => {
                refreshCalls.push({ root, projectId });
            },
            bindPreviewConversation: (conversationId: string): string => conversationId,
            adoptSupersedingPreviewClaim: (): boolean => true,
        } as unknown as QaapProjectBootstrapService;

        try {
            const result = await ensureTranscriptDevPreview(bootstrap, {
                projectId: 'github:juancristobalgd1/DOMINIQ',
                conversation: {
                    id: 'handoff-conv',
                    cwd: worktree,
                    parallelBaseCwd: '/workspace/repos/users/alice/juancristobalgd1/DOMINIQ',
                    worktreeBranch: 'qaap/handoff/handoff-conv',
                    messages: [],
                } as unknown as QaapAgentConversationDTO,
                skipConversationPortProbe: true,
            });

            expect(result).to.equal('https://qaap.example/qaap-preview/preview-handoff/');
            expect(refreshCalls).to.deep.equal([{ root: worktree, projectId: worktree }]);
            const request = new URL(calls[0]);
            expect(request.searchParams.getAll('projectId')).to.deep.equal([worktree, worktreeUri]);
            expect(request.searchParams.getAll('projectId')).to.not.include('github:juancristobalgd1/DOMINIQ');
        } finally {
            globalThis.fetch = originalFetch;
            if (originalWindow) {
                Object.defineProperty(globalThis, 'window', originalWindow);
            } else {
                Reflect.deleteProperty(globalThis, 'window');
            }
        }
    });

    it('deduplicates concurrent bootstrap requests for the same service', async () => {
        let releaseRefresh!: () => void;
        const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
        let refreshCalls = 0;
        const bootstrap = {
            refreshFromProjectRoot: async (): Promise<void> => {
                refreshCalls++;
                await refreshGate;
            },
            bindPreviewConversation: (conversationId: string): string => conversationId,
            getStateSnapshot: () => ({ descriptor: undefined }),
        } as unknown as QaapProjectBootstrapService;

        const first = ensureTranscriptDevPreview(bootstrap, {
            workspaceRoot: '/workspace/repos/project',
            projectId: 'project',
            skipConversationPortProbe: true,
        });
        const second = ensureTranscriptDevPreview(bootstrap, {
            workspaceRoot: '/workspace/repos/project',
            projectId: 'project',
            skipConversationPortProbe: true,
        });

        expect(second).to.equal(first);
        releaseRefresh();
        await Promise.all([first, second]);
        expect(refreshCalls).to.equal(1);
    });

    it('keeps concurrent requests for different conversations independent', async () => {
        // Stub the current-preview lookup: a real fetch to the jsdom origin (localhost) with no
        // server listening takes ~2s to be refused on Windows and times the test out.
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async (): Promise<Response> => ({ ok: false } as Response)) as typeof fetch;
        let releaseRefresh!: () => void;
        const refreshGate = new Promise<void>(resolve => { releaseRefresh = resolve; });
        let refreshCalls = 0;
        const bootstrap = {
            refreshFromProjectRoot: async (): Promise<void> => {
                refreshCalls++;
                await refreshGate;
            },
            bindPreviewConversation: (conversationId: string): string => conversationId,
            getStateSnapshot: () => ({ descriptor: undefined }),
        } as unknown as QaapProjectBootstrapService;

        try {
            const first = ensureTranscriptDevPreview(bootstrap, {
                conversationId: 'conversation-a',
                workspaceRoot: '/workspace/repos/project',
                projectId: 'project',
                skipConversationPortProbe: true,
            });
            const second = ensureTranscriptDevPreview(bootstrap, {
                conversationId: 'conversation-b',
                workspaceRoot: '/workspace/repos/project',
                projectId: 'project',
                skipConversationPortProbe: true,
            });

            expect(second).not.to.equal(first);
            releaseRefresh();
            await Promise.all([first, second]);
            expect(refreshCalls).to.equal(2);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('returns immediately when runDevServer leaves bootstrap outside starting/installing/running', async () => {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = (async (): Promise<Response> => ({ ok: false } as Response)) as typeof fetch;
        let runDevServerCalls = 0;
        const bootstrap = {
            refreshFromProjectRoot: async (): Promise<void> => undefined,
            bindPreviewConversation: (conversationId: string): string => conversationId,
            runDevServer: async (): Promise<void> => { runDevServerCalls += 1; },
            getStateSnapshot: () => ({
                phase: 'dismissed',
                descriptor: { name: 'kalea', nodeModulesPresent: true },
            }),
            onStateChange: () => { throw new Error('must not wait 180 s when no launch is active'); },
        } as unknown as QaapProjectBootstrapService;

        try {
            const result = await ensureTranscriptDevPreview(bootstrap, {
                conversationId: 'conv-idle',
                workspaceRoot: '/workspace/repos/kalea',
                projectId: 'github:owner/kalea',
                skipConversationPortProbe: true,
            });
            expect(result).to.equal(undefined);
            expect(runDevServerCalls).to.equal(1);
        } finally {
            globalThis.fetch = originalFetch;
        }
    });
});
