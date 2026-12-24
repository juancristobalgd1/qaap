// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    buildConversationListMetrics,
    conversationMessagesHaveGitOperation,
    conversationTurnProgressRatio,
    estimateToolArgFileDiffStats,
    extractToolArgFilePath,
    formatReadToolDetailFromArgs,
    formatToolActivityLabel,
    parseDiffStatsFromText,
    resolveLastSidebarGitActionKind,
    sidebarGitActionKindFromText,
    textInvokesGit,
} from './qaap-agent-conversation-list-metrics';
import { createComposerGitActionDisplayMarker } from './qaap-composer-git-action-display';

describe('textInvokesGit', () => {
    it('detects git commands in shell text and JSON args', () => {
        expect(textInvokesGit('git status')).to.equal(true);
        expect(textInvokesGit('cd repo && git push origin main')).to.equal(true);
        expect(textInvokesGit('{"command":"git diff --stat"}')).to.equal(true);
    });

    it('ignores unrelated words and empty input', () => {
        expect(textInvokesGit('')).to.equal(false);
        expect(textInvokesGit('github.com/org/repo')).to.equal(false);
        expect(textInvokesGit('legit refactor')).to.equal(false);
    });
});

describe('conversationMessagesHaveGitOperation', () => {
    it('sets hasGitOperation via buildConversationListMetrics when git ran in a tool', () => {
        expect(conversationMessagesHaveGitOperation([
            {
                role: 'agent',
                content: '',
                createdAt: 1,
                segments: [{
                    type: 'tool',
                    toolUseId: 'tu1',
                    name: 'Bash',
                    args: '{"command":"git commit -m fix"}',
                    finished: true,
                }],
            },
        ])).to.equal(true);
        const metrics = buildConversationListMetrics({
            status: 'idle',
            messages: [{
                role: 'user',
                content: 'please run git pull',
                createdAt: 1,
            }],
        });
        expect(metrics.hasGitOperation).to.equal(true);
    });

    it('records lastGitActionKind from tool git verbs', () => {
        const metrics = buildConversationListMetrics({
            status: 'idle',
            messages: [{
                role: 'agent',
                content: '',
                createdAt: 1,
                segments: [{
                    type: 'tool',
                    toolUseId: 'tu1',
                    name: 'Bash',
                    args: '{"command":"git commit -m fix"}',
                    finished: true,
                }],
            }],
        });
        expect(metrics.hasGitOperation).to.equal(true);
        expect(metrics.lastGitActionKind).to.equal('commit');
    });
});

describe('resolveLastSidebarGitActionKind', () => {
    it('classifies git CLI verbs into sidebar kinds', () => {
        expect(sidebarGitActionKindFromText('git push origin HEAD')).to.equal('push');
        expect(sidebarGitActionKindFromText('git commit -am fix')).to.equal('commit');
        expect(sidebarGitActionKindFromText('git checkout -b feat/x')).to.equal('branch');
        expect(sidebarGitActionKindFromText('git status')).to.equal('changes');
    });

    it('prefers the newest composer git-action marker', () => {
        const marker = createComposerGitActionDisplayMarker({
            action: 'commit-push',
            label: 'Commit & Push',
            status: 'completed',
            branch: 'main',
        });
        expect(resolveLastSidebarGitActionKind([
            {
                role: 'agent',
                content: '',
                createdAt: 1,
                segments: [{
                    type: 'tool',
                    toolUseId: 'tu1',
                    name: 'Bash',
                    args: '{"command":"git status"}',
                    finished: true,
                }],
            },
            { role: 'user', content: marker, createdAt: 2 },
        ])).to.equal('push');
    });

    it('ignores git verbs that only appear in prose or tool output', () => {
        expect(resolveLastSidebarGitActionKind([
            {
                role: 'agent',
                content: 'Done. You can now run `git push` to publish the branch.',
                createdAt: 1,
                segments: [{
                    type: 'tool',
                    toolUseId: 'tu1',
                    name: 'Read',
                    args: '{"file_path":"README.md"}',
                    result: 'Run git commit -m "msg" && git push when ready.',
                    finished: true,
                }],
            },
            { role: 'user', content: 'please git push it later', createdAt: 2 },
        ])).to.equal(undefined);
    });
});

describe('parseDiffStatsFromText', () => {
    it('parses git combined insert/delete summary', () => {
        expect(parseDiffStatsFromText('3 files changed, 12 insertions(+), 23 deletions(-)'))
            .to.deep.equal({ added: 12, removed: 23 });
    });

    it('parses singular forms (1 insertion, 1 deletion)', () => {
        expect(parseDiffStatsFromText('1 file changed, 1 insertion(+), 1 deletion(-)'))
            .to.deep.equal({ added: 1, removed: 1 });
    });

    it('parses insertions-only summary', () => {
        expect(parseDiffStatsFromText('2 files changed, 8 insertions(+)'))
            .to.deep.equal({ added: 8, removed: 0 });
    });

    it('parses deletions-only summary', () => {
        expect(parseDiffStatsFromText('1 file changed, 4 deletions(-)'))
            .to.deep.equal({ added: 0, removed: 4 });
    });

    it('parses cursor-style +N -M', () => {
        expect(parseDiffStatsFromText('summary +12 -23 done'))
            .to.deep.equal({ added: 12, removed: 23 });
    });

    it('parses cursor-style with en-dash', () => {
        expect(parseDiffStatsFromText('+5 –23'))
            .to.deep.equal({ added: 5, removed: 23 });
    });

    it('returns undefined for empty or non-diff text', () => {
        expect(parseDiffStatsFromText('')).to.be.undefined;
        expect(parseDiffStatsFromText('no changes')).to.be.undefined;
    });
});

describe('estimateToolArgFileDiffStats', () => {
    it('counts old_string / new_string replace lines', () => {
        const args = JSON.stringify({
            path: 'en.ts',
            old_string: 'a\nb\nc',
            new_string: 'a\nx\ny\nz',
        });
        expect(estimateToolArgFileDiffStats(args)).to.deep.equal({ added: 4, removed: 3 });
    });

    it('counts Write content lines as additions', () => {
        const args = JSON.stringify({
            file_path: 'new.ts',
            content: 'line1\nline2\nline3\n',
        });
        expect(estimateToolArgFileDiffStats(args)).to.deep.equal({ added: 3, removed: 0 });
    });

    it('sums multi-edit payloads', () => {
        const args = JSON.stringify({
            path: 'a.ts',
            edits: [
                { old_string: 'one', new_string: 'one\ntwo' },
                { oldString: 'x\ny', newString: 'z' },
            ],
        });
        expect(estimateToolArgFileDiffStats(args)).to.deep.equal({ added: 3, removed: 3 });
    });

    it('returns undefined without editable payloads', () => {
        expect(estimateToolArgFileDiffStats('{"path":"a.ts"}')).to.be.undefined;
        expect(estimateToolArgFileDiffStats('')).to.be.undefined;
    });
});

describe('formatToolActivityLabel', () => {
    it('maps search tools to Searching', () => {
        expect(formatToolActivityLabel('Grep')).to.equal('Searching');
        expect(formatToolActivityLabel('web_search')).to.equal('Searching');
        expect(formatToolActivityLabel('Glob')).to.equal('Searching');
    });

    it('maps pure Read tools to a minimal Read label', () => {
        expect(formatToolActivityLabel('Read')).to.equal('Read');
        expect(formatToolActivityLabel('list_dir')).to.equal('Reading files');
    });

    it('maps bash/shell tools to Running command', () => {
        expect(formatToolActivityLabel('Bash')).to.equal('Ran command');
        expect(formatToolActivityLabel('run_command')).to.equal('Ran command');
    });

    it('maps write/edit tools to Editing', () => {
        expect(formatToolActivityLabel('Edit')).to.equal('Edited file');
        expect(formatToolActivityLabel('Write')).to.equal('Created file');
        expect(formatToolActivityLabel('patch')).to.equal('Edited file');
    });

    it('maps think tools to Thinking', () => {
        expect(formatToolActivityLabel('think')).to.equal('Thinking');
    });

    it('humanizes unknown tool names by replacing underscores', () => {
        expect(formatToolActivityLabel('custom_tool')).to.equal('custom tool');
    });

    it('returns Working for empty string', () => {
        expect(formatToolActivityLabel('')).to.equal('Working');
    });

    it('returns Working when tool name is missing during streaming', () => {
        expect(formatToolActivityLabel(undefined)).to.equal('Working');
        expect(formatToolActivityLabel(null)).to.equal('Working');
    });

    it('enriches edit label with last two path segments from JSON args', () => {
        expect(formatToolActivityLabel('str_replace_editor', '{"path":"src/auth/login.ts"}')).to.equal('Edited file: auth/login.ts');
        expect(formatToolActivityLabel('Edit', '{"path":"packages/core/src/app.ts"}')).to.equal('Edited file: src/app.ts');
    });

    it('enriches bash label with command from JSON args', () => {
        expect(formatToolActivityLabel('Bash', '{"command":"npm test"}')).to.equal('Ran command: npm test');
        expect(formatToolActivityLabel('Bash', '{"command":"pnpm dev"}')).to.equal('Started server: pnpm dev');
        expect(formatToolActivityLabel('Bash', '{"command":"open http://localhost:5173/preview"}'))
            .to.equal('Ran command: open http://localhost:5173/preview');
    });

    it('enriches search label with pattern from JSON args', () => {
        expect(formatToolActivityLabel('Grep', '{"pattern":"findIndex"}')).to.equal('Searching: findIndex');
    });

    it('enriches read label with basename and line range from JSON args', () => {
        expect(formatToolActivityLabel('Read', '{"file_path":"src/index.ts"}')).to.equal('Read index.ts');
        expect(formatToolActivityLabel('Read', '{"file_path":"mobile-projects-panel.ts","offset":2505,"limit":50}'))
            .to.equal('Read mobile-projects-panel.ts L2505-2554');
    });

    it('extractToolArgFilePath reads common path fields and partial JSON', () => {
        expect(extractToolArgFilePath('{"file_path":"src/index.ts"}')).to.equal('src/index.ts');
        expect(extractToolArgFilePath('{"filePath":"packages/core/src/app.ts"}')).to.equal('packages/core/src/app.ts');
        expect(extractToolArgFilePath('{"target_file":"foo.ts"}')).to.equal('foo.ts');
        expect(extractToolArgFilePath('{"file_path":"src/config.ts"}')).to.equal('src/config.ts');
        expect(extractToolArgFilePath('<path>/repo/src/store.tsx</path>')).to.equal('/repo/src/store.tsx');
        expect(extractToolArgFilePath('<path>/repo/src/components/Trace.tsx')).to.equal('/repo/src/components/Trace.tsx');
        expect(extractToolArgFilePath('partial {"file_path":"mobile-projects-panel.ts"')).to.equal('mobile-projects-panel.ts');
    });

    it('formatReadToolDetailFromArgs survives partial JSON args while streaming', () => {
        expect(formatReadToolDetailFromArgs('{"file_path":"src/auth.ts"}')).to.equal('auth.ts');
        expect(formatReadToolDetailFromArgs('partial {"file_path":"mobile-projects-panel.ts"')).to.equal('mobile-projects-panel.ts');
    });

    it('falls back to generic label when args is not valid JSON', () => {
        expect(formatToolActivityLabel('Bash', 'not json')).to.equal('Ran command');
        expect(formatToolActivityLabel('Edit', 'partial {')).to.equal('Edited file');
    });

    it('falls back to generic label when args has no recognised detail field', () => {
        expect(formatToolActivityLabel('Bash', '{"timeout":30}')).to.equal('Ran command');
    });
});

describe('buildConversationListMetrics', () => {
    it('exposes streaming activity and turn start', () => {
        const metrics = buildConversationListMetrics({
            status: 'streaming',
            messages: [
                { role: 'user', content: 'fix tests', createdAt: 1000 },
                {
                    role: 'agent',
                    content: '',
                    createdAt: 1100,
                    segments: [{
                        type: 'tool',
                        toolUseId: 't1',
                        name: 'Grep',
                        args: 'pattern',
                        finished: false,
                    }],
                },
            ],
        });
        expect(metrics.activityLabel).to.equal('Searching');
        expect(metrics.turnStartedAt).to.equal(1000);
        expect(metrics.turnProgressCurrent).to.equal(1);
        expect(metrics.turnProgressTotal).to.equal(1);
    });

    it('derives streaming activity from traceEvents without segments', () => {
        const metrics = buildConversationListMetrics({
            status: 'streaming',
            messages: [
                { role: 'user', content: 'run tests', createdAt: 1000 },
                {
                    role: 'agent',
                    content: '',
                    createdAt: 1100,
                    traceEvents: [{
                        type: 'tool_call',
                        id: 'tool-1',
                        name: 'Bash',
                        args: '{"command":"npm test"}',
                        status: 'running',
                    }],
                },
            ],
        });
        expect(metrics.activityLabel).to.equal('Ran command: npm test');
        expect(metrics.turnProgressCurrent).to.equal(1);
        expect(metrics.turnProgressTotal).to.equal(1);
    });

    it('counts finished and active tools in the current turn', () => {
        const metrics = buildConversationListMetrics({
            status: 'streaming',
            messages: [
                { role: 'user', content: 'go', createdAt: 1000 },
                {
                    role: 'agent',
                    content: '',
                    createdAt: 1100,
                    segments: [
                        {
                            type: 'tool',
                            toolUseId: 't1',
                            name: 'Read',
                            args: '{}',
                            finished: true,
                        },
                        {
                            type: 'tool',
                            toolUseId: 't2',
                            name: 'Read',
                            args: '{}',
                            finished: true,
                        },
                        {
                            type: 'tool',
                            toolUseId: 't3',
                            name: 'Read',
                            args: '{}',
                            finished: true,
                        },
                        {
                            type: 'tool',
                            toolUseId: 't4',
                            name: 'Read',
                            args: '{}',
                            finished: true,
                        },
                        {
                            type: 'tool',
                            toolUseId: 't5',
                            name: 'Grep',
                            args: '{}',
                            finished: false,
                        },
                        {
                            type: 'tool',
                            toolUseId: 't6',
                            name: 'Bash',
                            args: '{}',
                            finished: false,
                        },
                    ],
                },
            ],
        });
        expect(metrics.turnProgressCurrent).to.equal(5);
        expect(metrics.turnProgressTotal).to.equal(6);
    });

    it('estimates early-turn progress before tools appear', () => {
        const metrics = buildConversationListMetrics({
            status: 'streaming',
            messages: [
                { role: 'user', content: 'plan', createdAt: 2000 },
                {
                    role: 'agent',
                    content: '',
                    createdAt: 2100,
                    segments: [{ type: 'thinking', content: 'hmm' }],
                },
            ],
        });
        expect(metrics.turnProgressCurrent).to.equal(2);
        expect(metrics.turnProgressTotal).to.equal(6);
    });

    it('shows Thinking when last segment is thinking and no text yet', () => {
        const metrics = buildConversationListMetrics({
            status: 'streaming',
            messages: [
                { role: 'user', content: 'plan it', createdAt: 2000 },
                {
                    role: 'agent',
                    content: '',
                    createdAt: 2100,
                    segments: [{ type: 'thinking', content: 'considering options' }],
                },
            ],
        });
        expect(metrics.activityLabel).to.equal('Thinking');
    });

    it('exposes diff stats and duration for a completed turn', () => {
        const metrics = buildConversationListMetrics({
            status: 'idle',
            messages: [
                { role: 'user', content: 'ship it', createdAt: 1000 },
                {
                    role: 'agent',
                    content: 'done\n3 files changed, 5 insertions(+), 2 deletions(-)',
                    createdAt: 5000,
                },
            ],
        });
        expect(metrics.linesAdded).to.equal(5);
        expect(metrics.linesRemoved).to.equal(2);
        expect(metrics.lastTurnDurationMs).to.equal(4000);
    });

    it('uses the latest agent message that reports stats, not the sum over all messages', () => {
        const metrics = buildConversationListMetrics({
            status: 'idle',
            messages: [
                { role: 'user', content: 'first', createdAt: 1000 },
                {
                    role: 'agent',
                    content: '3 files changed, 2 insertions(+), 1 deletions(-)',
                    createdAt: 2000,
                },
                { role: 'user', content: 'second', createdAt: 3000 },
                {
                    role: 'agent',
                    content: 'more work +3 -4',
                    createdAt: 4000,
                },
            ],
        });
        expect(metrics.linesAdded).to.equal(3);
        expect(metrics.linesRemoved).to.equal(4);
    });

    it('repeated git stat snapshots across messages are not counted again', () => {
        const stat = '3 files changed, 10 insertions(+), 2 deletions(-)';
        const metrics = buildConversationListMetrics({
            status: 'idle',
            messages: [
                { role: 'user', content: 'go', createdAt: 1000 },
                { role: 'agent', content: stat, createdAt: 2000 },
                { role: 'agent', content: stat, createdAt: 3000 },
                { role: 'agent', content: stat, createdAt: 4000 },
            ],
        });
        expect(metrics.linesAdded).to.equal(10);
        expect(metrics.linesRemoved).to.equal(2);
    });

    it('a later agent message without stats keeps the last stats that were reported', () => {
        const metrics = buildConversationListMetrics({
            status: 'idle',
            messages: [
                { role: 'user', content: 'go', createdAt: 1000 },
                { role: 'agent', content: '2 files changed, 7 insertions(+), 1 deletions(-)', createdAt: 2000 },
                { role: 'agent', content: 'all tests pass', createdAt: 3000 },
            ],
        });
        expect(metrics.linesAdded).to.equal(7);
        expect(metrics.linesRemoved).to.equal(1);
    });

    it('reads diff stats from tool result segments', () => {
        const metrics = buildConversationListMetrics({
            status: 'idle',
            messages: [
                { role: 'user', content: 'commit', createdAt: 1000 },
                {
                    role: 'agent',
                    content: '',
                    createdAt: 2000,
                    segments: [{
                        type: 'tool',
                        toolUseId: 'tu1',
                        name: 'Bash',
                        args: 'git diff --stat',
                        finished: true,
                        result: '1 file changed, 3 insertions(+), 1 deletions(-)',
                    }],
                },
            ],
        });
        expect(metrics.linesAdded).to.equal(3);
        expect(metrics.linesRemoved).to.equal(1);
    });

    it('returns no activity label when no active tool is running', () => {
        const metrics = buildConversationListMetrics({
            status: 'streaming',
            messages: [
                { role: 'user', content: 'hi', createdAt: 1000 },
                {
                    role: 'agent',
                    content: 'sure',
                    createdAt: 1100,
                    segments: [{ type: 'text', content: 'sure' }],
                },
            ],
        });
        expect(metrics.activityLabel).to.be.undefined;
    });

    it('returns empty metrics for failed status with no messages', () => {
        const metrics = buildConversationListMetrics({ status: 'failed', messages: [] });
        expect(metrics.activityLabel).to.be.undefined;
        expect(metrics.linesAdded).to.be.undefined;
        expect(metrics.lastTurnDurationMs).to.be.undefined;
    });

    it('returns no duration when agent message precedes user message', () => {
        const metrics = buildConversationListMetrics({
            status: 'idle',
            messages: [
                { role: 'agent', content: 'welcome', createdAt: 500 },
                { role: 'user', content: 'hi', createdAt: 1000 },
            ],
        });
        expect(metrics.lastTurnDurationMs).to.be.undefined;
    });
});

describe('conversationTurnProgressRatio', () => {
    it('clamps to a 0..1 range', () => {
        expect(conversationTurnProgressRatio(4, 6)).to.be.closeTo(4 / 6, 0.001);
        expect(conversationTurnProgressRatio(0, 0)).to.equal(0);
        expect(conversationTurnProgressRatio(8, 6)).to.equal(1);
    });
});

describe('buildConversationListMetrics memoization', () => {
    const agentReply = (content: string, createdAt: number): { role: 'agent'; content: string; createdAt: number } => ({
        role: 'agent',
        content,
        createdAt,
    });
    const userTurn = (createdAt: number): { role: 'user'; content: string; createdAt: number } => ({
        role: 'user',
        content: 'please change it',
        createdAt,
    });

    it('returns the same metrics object for the same messages array without recomputing', () => {
        const messages = [userTurn(1), agentReply('2 files changed, 10 insertions(+), 4 deletions(-)', 2)];
        const first = buildConversationListMetrics({ status: 'idle', messages });
        const second = buildConversationListMetrics({ status: 'idle', messages });
        expect(second).to.equal(first);
        expect(first.linesAdded).to.equal(10);
        expect(first.linesRemoved).to.equal(4);
    });

    it('recomputes when a message is appended to the same array', () => {
        const messages: Array<{ role: 'user' | 'agent'; content: string; createdAt: number }> = [
            userTurn(1),
            agentReply('1 file changed, 1 insertion(+)', 2),
        ];
        const before = buildConversationListMetrics({ status: 'idle', messages });
        messages.push(agentReply('3 files changed, 7 insertions(+), 2 deletions(-)', 3));
        const after = buildConversationListMetrics({ status: 'idle', messages });
        expect(after).to.not.equal(before);
        expect(after.linesAdded).to.equal(7);
        expect(after.linesRemoved).to.equal(2);
    });

    it('recomputes when a tool segment gets its result filled in place', () => {
        const segment: { type: 'tool'; id: string; name: string; result?: string } = { type: 'tool', id: 't1', name: 'bash' };
        const messages = [userTurn(1), { role: 'agent' as const, content: '', createdAt: 2, segments: [segment] }];
        const before = buildConversationListMetrics({ status: 'idle', messages } as unknown as Parameters<typeof buildConversationListMetrics>[0]);
        segment.result = '1 file changed, 5 insertions(+), 1 deletion(-)';
        const after = buildConversationListMetrics({ status: 'idle', messages } as unknown as Parameters<typeof buildConversationListMetrics>[0]);
        expect(after).to.not.equal(before);
        expect(after.linesAdded).to.equal(5);
    });

    it('never caches a streaming conversation, which changes in place', () => {
        const messages = [userTurn(1), agentReply('2 files changed, 3 insertions(+)', 2)];
        const first = buildConversationListMetrics({ status: 'streaming', messages });
        const second = buildConversationListMetrics({ status: 'streaming', messages });
        expect(second).to.not.equal(first);
    });

    it('recomputes when the status changes for the same messages', () => {
        const messages = [userTurn(1), agentReply('ok', 2)];
        const idle = buildConversationListMetrics({ status: 'idle', messages });
        const streaming = buildConversationListMetrics({ status: 'streaming', messages });
        expect(streaming).to.not.equal(idle);
        expect(streaming.turnStartedAt).to.equal(1);
        expect(idle.turnStartedAt).to.be.undefined;
    });

    it('names an MCP tool without the marks of its transport', () => {
        expect(formatToolActivityLabel('mcp__qaaq_fee9f87e9aa56881__qaaq_task_wait', '{"childIds":["a"]}')).to.equal('Waiting for subagents');
        expect(formatToolActivityLabel('qaaq_fee9f87e9aa56881_preview_start')).to.equal('preview start');
        expect(formatToolActivityLabel('mcp__notion__search_pages', '{"query":"x"}')).to.equal('notion: search pages');
    });

    it('names what a step did, without the shell or the folder of the copy it ran in', () => {
        expect(formatToolActivityLabel('Bash', JSON.stringify({ command: "/bin/zsh -lc 'git status --short'" }))).to.equal('Ran command: git status --short');
        expect(formatToolActivityLabel('Edit', JSON.stringify({ path: '/w/3655e20f/AYUDA.md' }))).to.equal('Edited file: AYUDA.md');
    });
});
