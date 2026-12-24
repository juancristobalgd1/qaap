// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import type { QaapCreateAgentTaskQaiqModel } from './qaap-agent-task-client';

/** An agent the user named in a message for part of the work, next to the one that answers it. */
export interface QaapTeammate {
    /** As it is written in the message: a model (`GPT-6.3-Astra`) or a harness (`Codex`). */
    readonly label: string;
    readonly agentId: string;
    /** Absent: the harness's own default. */
    readonly model?: QaapCreateAgentTaskQaiqModel;
}

const SCHEME = 'qaaq-agent:';
const TEAMMATE = /\[([^\]\n]+)\]\(qaaq-agent:([^)\s/]+)(?:\/([^)\s/]*)\/([^)\s/]*)\/([^)\s/]+))?\)/g;
/** After the `@` of a teammate: it is shown, and it never routes the message to that agent. */
export const QAAP_TEAMMATE_JOINER = '\u2060';

/**
 * How a message carries its teammates: a Markdown link in its text (`[GPT-6.3-Astra](qaaq-agent:codex/openai/codex/gpt-6.3-astra)`).
 * So they travel with the message wherever it goes (a queue, a retry, another computer), and no reader needs a field for them.
 */
export namespace QaapTeamMention {

    export function format({ label, agentId, model }: QaapTeammate): string {
        const target = [agentId, ...(model ? [model.provider ?? '', model.vendor ?? '', model.modelId] : [])];
        return `[${label.replace(/[[\]\n]/g, ' ').trim() || agentId}](${SCHEME}${target.map(part => encodeURIComponent(part).replace(/[()]/g, char => char === '(' ? '%28' : '%29')).join('/')})`;
    }

    export function parse(text: string): QaapTeammate[] {
        return [...text.matchAll(TEAMMATE)].map(([, label, agentId, provider, vendor, modelId]) => ({
            label, agentId: decode(agentId),
            ...(modelId ? { model: { provider: decode(provider), vendor: decode(vendor), modelId: decode(modelId) } as QaapCreateAgentTaskQaiqModel } : {}),
        }));
    }

    /** The text as people read it: `@GPT-6.3-Astra`. */
    export function plain(text: string): string {
        return replace(text, `@${QAAP_TEAMMATE_JOINER}`);
    }

    /** Each teammate as `prefix` and its label, or as what `write` answers for it. */
    export function replace(text: string, write: string | ((teammate: QaapTeammate) => string)): string {
        return text.includes(SCHEME)
            ? text.replace(TEAMMATE, (link: string, label: string) => typeof write === 'string' ? `${write}${label}` : write(parse(link)[0]))
            : text;
    }

    function decode(part: string | undefined): string {
        try {
            return decodeURIComponent(part ?? '');
        } catch {
            return part ?? '';
        }
    }
}
