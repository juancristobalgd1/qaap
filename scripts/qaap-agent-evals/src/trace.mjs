// Parses a `claude -p --output-format stream-json --verbose` trace (see SPEC: trace model).

const text = content => {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
    }
    return '';
};

/** Background sub-agents still working, from the system events. Background shell commands do not count. */
export function pendingAgents() {
    let tasks = [];
    return {
        see(data) {
            if (data.type === 'system' && data.subtype === 'background_tasks_changed') {
                tasks = (data.tasks ?? []).filter(task => task.task_type !== 'local_bash');
            }
        },
        get count() {
            return tasks.length;
        }
    };
}

const FRICTION = {
    noMatches: /\(eval\):\d+: no matches found:/g,
    documentUndefined: /document is not defined/g,
    notReadYet: /File has not been read yet/g
};

/** `echo "exit=${PIPESTATUS[0]}"` printed the label with nothing after it: the agent checked an exit code and saw none. */
function blankExitCodes(event) {
    if (event.name !== 'Bash') {
        return 0;
    }
    return [...String(event.input?.command ?? '').matchAll(/echo\s+"([^"$]*?)\$\{?PIPESTATUS\[0\]\}?/g)]
        .map(([, label]) => label.trim())
        .filter(label => label && event.result.split('\n').some(line => line.trimEnd().endsWith(label))).length;
}

/** Recurring obstacles over all tool results (main and sub); informative only. */
export function friction(events) {
    const counts = { bashCalls: 0, noMatches: 0, commandNotFound: 0, documentUndefined: 0, notReadYet: 0, blankExitCodes: 0, missingCommands: {} };
    for (const event of events) {
        if (event.kind !== 'tool') {
            continue;
        }
        counts.bashCalls += event.name === 'Bash' ? 1 : 0;
        counts.blankExitCodes += blankExitCodes(event);
        for (const [key, pattern] of Object.entries(FRICTION)) {
            counts[key] += event.result.match(pattern)?.length ?? 0;
        }
        for (const [, name] of event.result.matchAll(/\(eval\):\d+: command not found: (\S+)/g)) {
            counts.commandNotFound++;
            counts.missingCommands[name] = (counts.missingCommands[name] ?? 0) + 1;
        }
    }
    return counts;
}

export function parseTrace(raw) {
    const agents = pendingAgents();
    const events = [];
    const tools = new Map();
    const seenText = new Set();
    let result;
    let utilization;
    let resetsAt;
    let rejected = false;
    for (const line of raw.split('\n')) {
        let data;
        try {
            data = JSON.parse(line);
        } catch {
            continue;
        }
        agents.see(data);
        if (data.type === 'rate_limit_event') {
            const window = data.rate_limit_info?.unifiedWindows?.five_hour;
            utilization = window?.utilization ?? utilization;
            resetsAt = window?.resetsAt ?? resetsAt;
            rejected ||= data.rate_limit_info?.status === 'rejected';
            continue;
        }
        if (data.type === 'result') {
            result = data;
            continue;
        }
        if ((data.type !== 'assistant' && data.type !== 'user') || !Array.isArray(data.message?.content)) {
            continue;
        }
        const sub = !!data.parent_tool_use_id;
        const time = Date.parse(data.timestamp ?? data.written_at ?? '') || undefined;
        for (const block of data.message.content) {
            if (data.type === 'assistant' && block.type === 'text') {
                const key = `${data.message.id}\u0000${block.text}`;
                if (!seenText.has(key)) {
                    seenText.add(key);
                    events.push({ kind: 'text', sub, text: block.text });
                }
            } else if (data.type === 'assistant' && block.type === 'tool_use' && !tools.has(block.id)) {
                const event = { kind: 'tool', sub, name: block.name, input: block.input ?? {}, result: '', isError: false, seq: tools.size, time };
                tools.set(block.id, event);
                events.push(event);
            } else if (block.type === 'tool_result' && tools.has(block.tool_use_id)) {
                const event = tools.get(block.tool_use_id);
                event.result = text(block.content);
                event.isError = !!block.is_error;
                event.time = time ?? event.time;
            }
        }
    }
    const finalText = typeof result?.result === 'string' ? result.result : '';
    let apiError;
    if (!result) {
        apiError = 'no result event';
    } else if (result.is_error || result.subtype === 'error_during_execution') {
        apiError = `${result.subtype}: ${finalText.slice(0, 200)}`;
    } else if (rejected && /usage limit|hit your limit|rate limit/i.test(finalText)) {
        apiError = `usage limit: ${finalText.slice(0, 200)}`;
    }
    return { events, finalText, apiError, pendingAgents: agents.count, cost: result?.total_cost_usd ?? 0, utilization, resetsAt };
}
