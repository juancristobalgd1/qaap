// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

/** Counts only explicit usage reports. Never retain prompts or tool arguments in metrics. */
export interface QaapFirstStepSample {
    readonly firstStepInputTokens?: number;
    readonly firstOutputMs?: number;
}

const count = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** Measures the first observable assistant output, which a CLI may buffer beyond the first generated token. */
export class QaapAgentFirstStepMetrics {
    protected buffer = '';
    protected discard = false;
    protected hasOutput = false;
    protected hasUsage = false;
    protected codexUsedTool = false;

    constructor(
        protected readonly startedAt: number,
        protected readonly emit: (sample: QaapFirstStepSample) => void,
    ) { }

    push(chunk: string, now: number): void {
        if (this.hasUsage && this.hasOutput) {
            return;
        }
        let start = 0;
        while (start < chunk.length) {
            const end = chunk.indexOf('\n', start);
            const stop = end < 0 ? chunk.length : end;
            if (this.buffer.length + stop - start > 256 * 1024) {
                this.discard = true;
                this.buffer = '';
            }
            if (!this.discard) {
                this.buffer += chunk.slice(start, stop);
            }
            if (end < 0) {
                break;
            }
            const line = this.buffer;
            this.buffer = '';
            this.discard = false;
            start = end + 1;
            this.readLine(line, now);
            if (this.hasUsage && this.hasOutput) {
                break;
            }
        }
    }

    protected readLine(line: string, now: number): void {
        if (!line.startsWith('{')) {
            return;
        }
        try {
            const event = JSON.parse(line);
            const type = event.type;
            const item = event.item?.type;
            const content = event.message?.content;
            const codexItem = type === 'item.started' || type === 'item.completed';
            if (codexItem && ['command_execution', 'mcp_tool_call', 'web_search', 'file_change', 'collab_tool_call'].includes(item)) {
                this.codexUsedTool = true;
            }
            if (!this.hasOutput && (type === 'text' || type === 'tool_use'
                || (codexItem && (item === 'agent_message' || this.codexUsedTool))
                || (type === 'assistant' && Array.isArray(content)
                    && content.some((block: { type?: string }) => block?.type === 'text' || block?.type === 'tool_use'))
                || (type === 'stream_event' && event.event?.delta?.type === 'text_delta'))) {
                this.hasOutput = true;
                this.emit({ firstOutputMs: Math.max(0, now - this.startedAt) });
            }
            if (this.hasUsage) {
                return;
            }
            let input: number | undefined;
            if (type === 'step_finish') {
                const tokens = event.part?.tokens ?? event.tokens;
                const base = count(tokens?.input);
                if (base !== undefined) {
                    input = base + (count(tokens.cache?.read) ?? 0) + (count(tokens.cache?.write) ?? 0);
                }
                this.hasUsage = true;
            } else if (type === 'assistant' || (type === 'stream_event' && event.event?.type === 'message_start')) {
                const usage = (type === 'assistant' ? event.message : event.event.message)?.usage;
                const base = count(usage?.input_tokens);
                if (base !== undefined) {
                    input = base + (count(usage.cache_read_input_tokens) ?? 0) + (count(usage.cache_creation_input_tokens) ?? 0);
                }
            } else if (type === 'turn.completed' && !this.codexUsedTool) {
                // Codex input_tokens already includes cache reads. Multi-step totals cannot be split reliably.
                input = count(event.usage?.input_tokens);
            }
            if (input !== undefined) {
                this.hasUsage = true;
                this.emit({ firstStepInputTokens: input });
            }
        } catch {
            // Diagnostics must never interfere with a turn on malformed CLI output.
        }
    }
}
