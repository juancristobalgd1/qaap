// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentConversationDTO, QaapAgentMessageDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileProjectsTranscriptMessagesUserUi } from './mobile-projects-transcript-messages-user-ui';
import {
    createTranscriptUserPluginChips,
    fallbackTranscriptPluginName,
    setQaapTranscriptPluginChipProvider,
} from './qaap-transcript-plugin-chips';

describe('transcript plugin chips', () => {
    useSuiteJSDOM();

    afterEach(() => {
        setQaapTranscriptPluginChipProvider(undefined);
    });

    const provider = (known: Record<string, { name: string; iconUrl?: string }>, loaded: Promise<void> = Promise.resolve()): void => {
        setQaapTranscriptPluginChipProvider({
            describe: id => known[id],
            ready: () => loaded,
            createIcon: (iconUrl, className) => {
                const icon = document.createElement(iconUrl ? 'img' : 'span');
                icon.className = iconUrl ? className : `${className} codicon codicon-extensions`;
                if (iconUrl) {
                    (icon as HTMLImageElement).src = iconUrl;
                }
                return icon;
            },
        });
    };

    it('shows the plugin name and its own icon, in the attachment chip style', () => {
        provider({ 'figma@official': { name: 'Figma', iconUrl: '/qaap/api/plugins/icons/figma.png' } });
        const [chip] = createTranscriptUserPluginChips(['figma@official']);

        expect(chip.className).to.equal('theia-mobile-agent-transcript-user-context-chip');
        expect(chip.dataset.kind).to.equal('plugin');
        expect(chip.querySelector('.theia-mobile-agent-transcript-user-context-chip-title')?.textContent).to.equal('Figma');
        const icon = chip.querySelector('img.theia-mobile-agent-transcript-user-context-chip-icon')!;
        expect(icon.getAttribute('src')).to.equal('/qaap/api/plugins/icons/figma.png');
    });

    it('falls back to the generic glyph and a name from the id when nothing is known', () => {
        const [chip] = createTranscriptUserPluginChips(['aws-transform@official']);

        expect(chip.querySelector('.theia-mobile-agent-transcript-user-context-chip-title')?.textContent).to.equal('Aws Transform');
        expect(chip.querySelector('.codicon-extensions')).to.not.equal(null);
        expect(fallbackTranscriptPluginName('x_y@m')).to.equal('X Y');
    });

    it('fills in the name and icon once the provider has loaded', async () => {
        const known: Record<string, { name: string; iconUrl?: string }> = {};
        let loaded: () => void = () => undefined;
        provider(known, new Promise<void>(resolve => { loaded = resolve; }));
        const [chip] = createTranscriptUserPluginChips(['figma@official']);
        document.body.append(chip);
        expect(chip.textContent).to.equal('Figma');

        known['figma@official'] = { name: 'Figma Design', iconUrl: '/qaap/api/plugins/icons/figma.png' };
        loaded();
        await new Promise(resolve => window.setTimeout(resolve, 0));

        expect(chip.textContent).to.equal('Figma Design');
        expect(chip.querySelector('img')).to.not.equal(null);
    });

    it('renders no chip without plugin ids and one chip per distinct id', () => {
        expect(createTranscriptUserPluginChips(undefined)).to.have.length(0);
        expect(createTranscriptUserPluginChips([])).to.have.length(0);
        expect(createTranscriptUserPluginChips(['a@m', 'a@m', 'b@m'])).to.have.length(2);
    });

    describe('in the user bubble', () => {
        const userUi = (): MobileProjectsTranscriptMessagesUserUi => new MobileProjectsTranscriptMessagesUserUi(
            { transcriptComposerSummary: undefined } as never,
            {} as never,
            { renderTranscriptRichContent: (el: HTMLElement, text: string) => { el.textContent = text; } } as never,
            () => undefined,
        );
        const conv = { id: 'c', status: 'idle', messages: [] } as unknown as QaapAgentConversationDTO;
        const row = (msg: Partial<QaapAgentMessageDTO>): HTMLElement => userUi().createTranscriptUserMessageRow(
            { id: 'm1', role: 'user', content: 'hola', createdAt: 1, ...msg } as QaapAgentMessageDTO, conv, { readOnly: true });

        it('lists the attached plugins above the text', () => {
            provider({ 'figma@official': { name: 'Figma' } });
            const wrap = row({ pluginIds: ['figma@official'] });

            expect(wrap.querySelector('.theia-mobile-agent-transcript-user-context-chips [data-kind="plugin"]')?.textContent).to.equal('Figma');
            expect(wrap.querySelector('.theia-mobile-agent-transcript-msg.theia-mod-user')?.textContent).to.equal('hola');
        });

        it('renders an old message without the field exactly as before', () => {
            const wrap = row({});

            expect(wrap.querySelector('.theia-mobile-agent-transcript-user-context-chips')).to.equal(null);
            expect(wrap.querySelector('[data-kind="plugin"]')).to.equal(null);
            expect(wrap.querySelector('.theia-mobile-agent-transcript-msg.theia-mod-user')?.textContent).to.equal('hola');
        });
    });
});
