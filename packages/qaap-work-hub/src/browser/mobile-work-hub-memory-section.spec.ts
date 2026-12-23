// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import { MobileWorkHubMemorySection, toMobileWorkHubMemoryProjects, type MobileWorkHubMemorySectionOptions } from './mobile-work-hub-memory-section';

describe('MobileWorkHubMemorySection', () => {

    useSuiteJSDOM();

    const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

    async function create(overrides: Partial<MobileWorkHubMemorySectionOptions> = {}): Promise<{
        section: MobileWorkHubMemorySection; requests: { path: string; body: Record<string, string> }[]; instructions: string[];
        notes: HTMLTextAreaElement; own: HTMLTextAreaElement; saveOwn: HTMLButtonElement; saveNotes: HTMLButtonElement; project: HTMLSelectElement; status: () => string;
    }> {
        const requests: { path: string; body: Record<string, string> }[] = [];
        const instructions: string[] = [];
        const section = new MobileWorkHubMemorySection({
            loadProjects: async () => [{ cwd: '/a', label: 'A' }, { cwd: '/b', label: 'B' }],
            currentProjectCwd: () => '/b',
            personalInstructions: 'Answer in Spanish.',
            savePersonalInstructions: async text => { instructions.push(text); },
            fetchImpl: async (path, init) => {
                const body = JSON.parse(String(init.body));
                requests.push({ path, body });
                if (body.text === 'conflict') {
                    return { ok: false, status: 409, statusText: '', json: async () => ({ error: 'The notes changed' }) } as Response;
                }
                return { ok: true, json: async () => ({ text: body.text ?? `- note of ${body.cwd}`, revision: `r${requests.length}` }) } as Response;
            },
            ...overrides,
        });
        document.body.append(section.node);
        await section.show();
        const [own, notes] = section.node.querySelectorAll('textarea');
        const [saveOwn, saveNotes] = section.node.querySelectorAll('button');
        return {
            section, requests, instructions, own, notes, saveOwn, saveNotes, project: section.node.querySelector('select')!,
            status: () => [...section.node.querySelectorAll('.qaap-memory-status')].pop()!.textContent!,
        };
    }

    function type(input: HTMLTextAreaElement, text: string): void {
        input.value = text;
        input.dispatchEvent(new window.Event('input'));
    }

    it('shows the notes of the current project and saves an edit with the version it started from', async () => {
        const { requests, notes, saveNotes, project, status } = await create();
        expect([project.value, notes.value, saveNotes.disabled]).to.deep.equal(['/b', '- note of /b', true]);
        type(notes, '- corrected');
        expect(saveNotes.disabled).to.equal(false);
        saveNotes.click();
        await settle();
        expect(requests[1].body).to.deep.equal({ cwd: '/b', text: '- corrected', revision: 'r1' });
        expect([status(), saveNotes.disabled]).to.deep.equal(['Saved', true]);
    });

    it('keeps the text when the notes changed meanwhile', async () => {
        const { notes, saveNotes, status } = await create();
        type(notes, 'conflict');
        saveNotes.click();
        await settle();
        expect([notes.value, status(), saveNotes.disabled]).to.deep.equal(['conflict', 'The notes changed', false]);
    });

    it('does not leave a project with unsaved changes', async () => {
        const { requests, notes, project } = await create();
        type(notes, '- typed');
        project.value = '/a';
        project.dispatchEvent(new window.Event('change'));
        expect([project.value, notes.value, requests.length]).to.deep.equal(['/b', '- typed', 1]);
        type(notes, '- note of /b');
        project.value = '/a';
        project.dispatchEvent(new window.Event('change'));
        await settle();
        expect(notes.value).to.equal('- note of /a');
    });

    it('saves the personal instructions', async () => {
        const { own, saveOwn, instructions } = await create();
        expect([own.value, saveOwn.disabled]).to.deep.equal(['Answer in Spanish.', true]);
        type(own, ' Short answers. ');
        saveOwn.click();
        await settle();
        expect(instructions).to.deep.equal(['Short answers.']);
    });

    it('still offers the instructions without a project', async () => {
        const { notes, own, project } = await create({ loadProjects: async () => [] });
        expect([notes.disabled, own.disabled, project.hidden]).to.deep.equal([true, false, true]);
    });

    it('lists a local folder by its path', () => {
        const uri = { path: { toString: () => '/x/y' } };
        expect(toMobileWorkHubMemoryProjects([{ id: '1', name: 'y', uri }, { id: '2', name: 'y again', uri }] as never)).to.deep.equal([{ cwd: '/x/y', label: 'y' }]);
        expect(toMobileWorkHubMemoryProjects([], '/open/shop/')).to.deep.equal([{ cwd: '/open/shop/', label: 'shop' }]);
    });
});
