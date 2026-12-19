// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// The device tools of Qaaq's own MCP server (`@theia/qaap-devices`) reach the transcript under each harness's
// naming: `qaaq_<hex>_device_run` (OpenCode/Codex), `mcp__qaaq-<id>__device_run` (Claude Code), or bare.

export type QaapTranscriptDeviceToolOperation = 'list' | 'open' | 'run' | 'screenshot' | 'close';

const DEVICE_TOOL_PATTERN = /(?:^|[_.-])device_(list|open|run|screenshot|close)$/i;
const SCREENSHOT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The device operation of a tool name, or `undefined` for any other tool. */
export function parseQaapTranscriptDeviceToolOperation(name: string | undefined): QaapTranscriptDeviceToolOperation | undefined {
    const match = name ? DEVICE_TOOL_PATTERN.exec(name.trim()) : undefined;
    return match ? match[1].toLowerCase() as QaapTranscriptDeviceToolOperation : undefined;
}

/** The kept screenshot id in a `device_screenshot` text result (`{"deviceId": …, "screenshotId": …}`). */
export function parseQaapTranscriptDeviceScreenshotId(result: string | undefined): string | undefined {
    if (!result) {
        return undefined;
    }
    const match = /"screenshotId"\s*:\s*"([0-9a-f-]{36})"/.exec(result);
    return match && SCREENSHOT_ID_PATTERN.test(match[1]) ? match[1] : undefined;
}

/** Short row detail for a device tool call, from its JSON arguments. */
export function formatQaapTranscriptDeviceToolDetail(operation: QaapTranscriptDeviceToolOperation, args: string | undefined): string {
    let input: Record<string, unknown> = {};
    try {
        const parsed: unknown = args ? JSON.parse(args) : {};
        input = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    } catch {
        input = {};
    }
    switch (operation) {
        case 'run': {
            const list = Array.isArray(input.args) ? input.args.filter((item): item is string => typeof item === 'string') : [];
            return list.length > 0 ? list.join(' ') : 'run';
        }
        case 'open':
            return typeof input.platform === 'string' ? `open ${input.platform}` : 'open';
        case 'list':
            return 'list devices';
        default:
            return operation;
    }
}
