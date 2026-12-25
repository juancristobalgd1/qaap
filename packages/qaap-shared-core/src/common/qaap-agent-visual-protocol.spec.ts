// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import {
    clampQaapAgentVisualHeight,
    isQaapAgentVisualToolCall,
    isQaapAgentVisualToolsEnabled,
    isQaapTranscriptVisualToolName,
    parseQaapAgentVisualRenderInput,
    QAAP_AGENT_VISUAL_MAX_HTML_BYTES,
    QAAP_AGENT_VISUAL_MAX_TITLE_LENGTH,
} from './qaap-agent-visual-protocol';

const SERVER = 'qaaq_0123456789abcdef';

describe('qaap-agent-visual-protocol', () => {

    describe('parseQaapAgentVisualRenderInput', () => {
        it('accepts a fragment with an optional title and height', () => {
            const parsed = parseQaapAgentVisualRenderInput({ html: '<p>Hi</p>', title: '  Sales  ', height: 300 });
            expect(parsed).to.deep.equal({ ok: true, input: { html: '<p>Hi</p>', title: 'Sales', height: 300 } });
        });

        it('rejects an empty or missing html', () => {
            expect(parseQaapAgentVisualRenderInput({ html: '   ' }).ok).to.equal(false);
            expect(parseQaapAgentVisualRenderInput({}).ok).to.equal(false);
            expect(parseQaapAgentVisualRenderInput(undefined).ok).to.equal(false);
        });

        it('rejects html above 256 KiB, counting UTF-8 bytes', () => {
            const big = 'a'.repeat(QAAP_AGENT_VISUAL_MAX_HTML_BYTES + 1);
            const parsed = parseQaapAgentVisualRenderInput({ html: big });
            expect(parsed.ok).to.equal(false);
            expect(parseQaapAgentVisualRenderInput({ html: 'a'.repeat(QAAP_AGENT_VISUAL_MAX_HTML_BYTES) }).ok).to.equal(true);
            // 'é' is two bytes: this text is 257 KiB of bytes at 131073 characters.
            expect(parseQaapAgentVisualRenderInput({ html: 'é'.repeat(QAAP_AGENT_VISUAL_MAX_HTML_BYTES / 2 + 1) }).ok).to.equal(false);
        });

        it('caps the title at 80 characters', () => {
            expect(parseQaapAgentVisualRenderInput({ html: 'x', title: 'a'.repeat(QAAP_AGENT_VISUAL_MAX_TITLE_LENGTH) }).ok).to.equal(true);
            expect(parseQaapAgentVisualRenderInput({ html: 'x', title: 'a'.repeat(QAAP_AGENT_VISUAL_MAX_TITLE_LENGTH + 1) }).ok).to.equal(false);
        });

        it('bounds the height to 120-1200 pixels', () => {
            expect(parseQaapAgentVisualRenderInput({ html: 'x', height: 119 }).ok).to.equal(false);
            expect(parseQaapAgentVisualRenderInput({ html: 'x', height: 1201 }).ok).to.equal(false);
            expect(parseQaapAgentVisualRenderInput({ html: 'x', height: Number.NaN }).ok).to.equal(false);
            expect(parseQaapAgentVisualRenderInput({ html: 'x', height: 120 }).ok).to.equal(true);
            expect(parseQaapAgentVisualRenderInput({ html: 'x', height: 1200 }).ok).to.equal(true);
        });
    });

    describe('isQaapAgentVisualToolCall', () => {
        it('matches html_render of exactly the task\'s server in all five harness spellings', () => {
            for (const name of [
                `mcp__${SERVER}__html_render`,
                `mcp_${SERVER}_html_render`,
                `${SERVER}_html_render`,
                `${SERVER}-html_render`,
                `${SERVER}/html_render`,
            ]) {
                expect(isQaapAgentVisualToolCall(name, SERVER), name).to.equal(true);
            }
        });

        it('refuses another server, a missing server name, or another tool', () => {
            expect(isQaapAgentVisualToolCall('mcp__qaaq_ffffffffffffffff__html_render', SERVER)).to.equal(false);
            expect(isQaapAgentVisualToolCall(`mcp__${SERVER}__html_render`, undefined)).to.equal(false);
            expect(isQaapAgentVisualToolCall(`mcp__${SERVER}__office_open`, SERVER)).to.equal(false);
            expect(isQaapAgentVisualToolCall('html_render', SERVER)).to.equal(false);
        });

        it('recognizes the persisted name for display, without a server name', () => {
            expect(isQaapTranscriptVisualToolName(`mcp__${SERVER}__html_render`)).to.equal(true);
            expect(isQaapTranscriptVisualToolName('html_render')).to.equal(true);
            expect(isQaapTranscriptVisualToolName('html_render_extra')).to.equal(false);
        });
    });

    it('clamps the height to the visual bounds', () => {
        expect(clampQaapAgentVisualHeight(50)).to.equal(120);
        expect(clampQaapAgentVisualHeight(640.4)).to.equal(640);
        expect(clampQaapAgentVisualHeight(5000)).to.equal(1200);
        expect(clampQaapAgentVisualHeight('tall')).to.equal(120);
    });

    it('is on unless QAAP_AGENT_VISUAL_TOOLS is 0', () => {
        expect(isQaapAgentVisualToolsEnabled({})).to.equal(true);
        expect(isQaapAgentVisualToolsEnabled({ QAAP_AGENT_VISUAL_TOOLS: '1' })).to.equal(true);
        expect(isQaapAgentVisualToolsEnabled({ QAAP_AGENT_VISUAL_TOOLS: '0' })).to.equal(false);
    });
});
