// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';

// Modules below may touch the DOM while loading; it is removed again after the imports.
const disableImportJSDOM = enableJSDOM();

import { expect } from 'chai';
import { useSuiteJSDOM } from '@theia/qaap-mobile-shell/lib/browser/test/qaap-jsdom-suite';
import type {
    QaapEnvVarImportRequest,
    QaapEnvVarImportResult,
    QaapEnvVarList,
    QaapEnvVarSummary,
    QaapEnvVarUpsertRequest,
} from '@theia/qaap-shared-core/lib/common/qaap-environment-variables-protocol';
import {
    MOBILE_WORK_HUB_ENV_VARS_SEARCH_THRESHOLD,
    MobileWorkHubEnvVarsProject,
    MobileWorkHubEnvVarsSection,
    toMobileWorkHubEnvVarsProjects,
} from './mobile-work-hub-env-vars-section';

disableImportJSDOM();

const SECRET = 'sk-ui-5e1a-must-not-render';

const flush = async (): Promise<void> => {
    for (let round = 0; round < 5; round++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
};

describe('MobileWorkHubEnvVarsSection', () => {

    useSuiteJSDOM();

    interface Harness {
        section: MobileWorkHubEnvVarsSection;
        listCalls: string[];
        upserts: QaapEnvVarUpsertRequest[];
        removes: Array<{ scope: string; name: string }>;
        imports: QaapEnvVarImportRequest[];
        stored: Map<string, QaapEnvVarSummary[]>;
        failNext: { message?: string };
        importResult: { current: QaapEnvVarImportResult };
        importGate: { current?: Promise<void> };
    }

    function createHarness(initial: Record<string, string[]> = {}, projects: MobileWorkHubEnvVarsProject[] = []): Harness {
        const stored = new Map<string, QaapEnvVarSummary[]>(Object.entries(initial).map(([scope, names]) =>
            [scope, names.map(name => ({ name, scope, hasValue: true as const, updatedAt: 1 }))]));
        const harness: Harness = {
            section: undefined as never,
            listCalls: [],
            upserts: [],
            removes: [],
            imports: [],
            stored,
            failNext: {},
            importResult: { current: { applied: false, entries: [], skippedLines: [] } },
            importGate: {},
        };
        const maybeFail = (): void => {
            if (harness.failNext.message) {
                const message = harness.failNext.message;
                harness.failNext = {};
                throw new Error(message);
            }
        };
        harness.section = new MobileWorkHubEnvVarsSection({
            client: {
                async list(scope: string): Promise<QaapEnvVarList> {
                    harness.listCalls.push(scope);
                    maybeFail();
                    return { scope, variables: [...(stored.get(scope) ?? [])].reverse(), limit: 100 };
                },
                async upsert(request: QaapEnvVarUpsertRequest): Promise<QaapEnvVarSummary> {
                    harness.upserts.push(request);
                    maybeFail();
                    const list = stored.get(request.scope) ?? [];
                    const summary: QaapEnvVarSummary = { name: request.name, scope: request.scope, hasValue: true, updatedAt: 2 };
                    stored.set(request.scope, [...list.filter(entry => entry.name !== (request.renameFrom ?? request.name)), summary]);
                    return summary;
                },
                async remove(scope: string, name: string): Promise<void> {
                    harness.removes.push({ scope, name });
                    maybeFail();
                    stored.set(scope, (stored.get(scope) ?? []).filter(entry => entry.name !== name));
                },
                async importDotEnv(request: QaapEnvVarImportRequest): Promise<QaapEnvVarImportResult> {
                    harness.imports.push(request);
                    await harness.importGate.current;
                    maybeFail();
                    return { ...harness.importResult.current, applied: request.apply === true };
                },
            },
            loadProjects: async () => projects,
        });
        document.body.append(harness.section.node);
        return harness;
    }

    const q = <T extends Element = HTMLElement>(harness: Harness, selector: string): T => {
        const element = harness.section.node.querySelector<T>(selector);
        if (!element) {
            throw new Error(`missing ${selector}`);
        }
        return element;
    };
    const rowNames = (harness: Harness): string[] => Array.from(harness.section.node.querySelectorAll('.qaap-env-vars-row')).map(row => (row as HTMLElement).dataset.name ?? '');
    const click = (element: Element): void => { element.dispatchEvent(new window.Event('click', { bubbles: true })); };
    const submit = async (harness: Harness): Promise<void> => {
        q<HTMLFormElement>(harness, '.qaap-env-vars-form').dispatchEvent(new window.Event('submit', { cancelable: true, bubbles: true }));
        await flush();
    };
    const fill = (harness: Harness, name: string, value: string): void => {
        q<HTMLInputElement>(harness, '.qaap-env-vars-name-input').value = name;
        q<HTMLInputElement>(harness, '.qaap-env-vars-value-input').value = value;
    };
    const formStatus = (harness: Harness): string => q(harness, '.qaap-env-vars-form .qaap-env-vars-form-status').textContent ?? '';

    describe('empty state', () => {
        it('shows the count, the add button and the empty card', async () => {
            const harness = createHarness();
            await harness.section.show();
            expect(q(harness, '.qaap-env-vars-title').textContent).to.equal('Variables · 0');
            expect(q(harness, '.qaap-env-vars-add').textContent).to.equal('+ Add variable');
            expect(q(harness, '.qaap-env-vars-empty-icon').textContent).to.equal('{}');
            expect(q(harness, '.qaap-env-vars-empty-title').textContent).to.equal('No variables yet');
            expect(q(harness, '.qaap-env-vars-empty-text').textContent).to.equal('Add a key and value, or import a .env file to add several at once.');
            expect(harness.section.node.querySelector('.qaap-env-vars-row')).to.equal(null);
        });

        it('shows a clear error, not the empty card, when the list cannot be loaded', async () => {
            const harness = createHarness();
            harness.failNext.message = 'Environment variables are not available here.';
            await harness.section.show();
            expect(q(harness, '.qaap-env-vars-load-failed').textContent).to.equal('Environment variables are not available here.');
            expect(harness.section.node.querySelector('.qaap-env-vars-empty')).to.equal(null);
            expect(q<HTMLButtonElement>(harness, '.qaap-env-vars-add').disabled).to.equal(true);
            expect(q<HTMLButtonElement>(harness, '.qaap-env-vars-add').hidden).to.equal(true);
            expect(q<HTMLButtonElement>(harness, '.qaap-env-vars-import').hidden).to.equal(true);
        });
    });

    describe('add', () => {
        it('takes a password value with a show/hide eye and adds the variable to All projects', async () => {
            const harness = createHarness();
            await harness.section.show();
            click(q(harness, '.qaap-env-vars-add'));
            const value = q<HTMLInputElement>(harness, '.qaap-env-vars-value-input');
            expect(q<HTMLFormElement>(harness, '.qaap-env-vars-form').hidden).to.equal(false);
            expect(harness.section.node.querySelector('.qaap-env-vars-empty')).to.equal(null);
            expect(value.type).to.equal('password');
            click(q(harness, '.qaap-env-vars-reveal'));
            expect(value.type).to.equal('text');
            expect(q(harness, '.qaap-env-vars-reveal').getAttribute('aria-pressed')).to.equal('true');
            click(q(harness, '.qaap-env-vars-reveal'));
            expect(value.type).to.equal('password');

            fill(harness, 'API_KEY', SECRET);
            await submit(harness);
            expect(harness.upserts).to.deep.equal([{ scope: 'all', name: 'API_KEY', value: SECRET }]);
            expect(q(harness, '.qaap-env-vars-title').textContent).to.equal('Variables · 1');
            expect(rowNames(harness)).to.deep.equal(['API_KEY']);
            expect(q(harness, '.qaap-env-vars-row-mask').textContent).to.equal('••••••');
            expect(harness.section.node.textContent).to.not.contain(SECRET);
            expect(q<HTMLFormElement>(harness, '.qaap-env-vars-form').hidden).to.equal(true);
            expect(value.value).to.equal('');
        });

        it('explains each problem inline and sends nothing', async () => {
            const harness = createHarness({ all: ['TAKEN'] });
            await harness.section.show();
            click(q(harness, '.qaap-env-vars-add'));
            const cases: Array<[string, string, RegExp]> = [
                ['', 'x', /Enter a name/],
                ['1ABC', 'x', /starts with a letter or underscore/],
                ['my-var', 'x', /starts with a letter or underscore/],
                ['PATH', 'x', /reserved by the system/],
                ['NODE_OPTIONS', 'x', /reserved by the system/],
                ['LD_PRELOAD', 'x', /reserved by the system/],
                ['QAAP_TOKEN', 'x', /reserved by the system/],
                ['TAKEN', 'x', /already exists/],
                ['NEW_ONE', '', /Enter a value/],
                ['NEW_ONE', 'x'.repeat(33 * 1024), /too large/],
            ];
            for (const [name, value, message] of cases) {
                fill(harness, name, value);
                await submit(harness);
                expect(formStatus(harness), `${name || '(empty)'}`).to.match(message);
            }
            expect(harness.upserts).to.deep.equal([]);
        });

        it('shows the backend\'s refusal and keeps the form open', async () => {
            const harness = createHarness();
            await harness.section.show();
            click(q(harness, '.qaap-env-vars-add'));
            fill(harness, 'OK_NAME', 'x');
            harness.failNext.message = 'At most 100 variables per scope.';
            await submit(harness);
            expect(formStatus(harness)).to.equal('At most 100 variables per scope.');
            expect(q<HTMLFormElement>(harness, '.qaap-env-vars-form').hidden).to.equal(false);
        });

        it('cancels without sending', async () => {
            const harness = createHarness();
            await harness.section.show();
            click(q(harness, '.qaap-env-vars-add'));
            fill(harness, 'DRAFT', 'x');
            click(q(harness, '.qaap-env-vars-form-actions .theia-button.secondary'));
            expect(q<HTMLFormElement>(harness, '.qaap-env-vars-form').hidden).to.equal(true);
            expect(harness.upserts).to.deep.equal([]);
            expect(q<HTMLInputElement>(harness, '.qaap-env-vars-value-input').value).to.equal('');
        });
    });

    describe('edit', () => {
        it('never shows the stored value: it offers "Replace value" and keeps the value when left empty', async () => {
            const harness = createHarness({ all: ['OLD_NAME'] });
            await harness.section.show();
            click(q(harness, '[data-name="OLD_NAME"] [data-action="edit"]'));
            const value = q<HTMLInputElement>(harness, '.qaap-env-vars-value-input');
            expect(q<HTMLInputElement>(harness, '.qaap-env-vars-name-input').value).to.equal('OLD_NAME');
            expect(value.value).to.equal('');
            expect(value.placeholder).to.equal('••••••');
            expect(q(harness, '.qaap-env-vars-form .qaap-env-vars-field-label:nth-of-type(2)').textContent).to.match(/Replace value/);

            q<HTMLInputElement>(harness, '.qaap-env-vars-name-input').value = 'NEW_NAME';
            await submit(harness);
            expect(harness.upserts).to.deep.equal([{ scope: 'all', name: 'NEW_NAME', renameFrom: 'OLD_NAME' }]);
            expect(rowNames(harness)).to.deep.equal(['NEW_NAME']);
        });

        it('replaces the value when one is typed', async () => {
            const harness = createHarness({ all: ['KEEP_NAME'] });
            await harness.section.show();
            click(q(harness, '[data-name="KEEP_NAME"] [data-action="edit"]'));
            q<HTMLInputElement>(harness, '.qaap-env-vars-value-input').value = 'fresh';
            await submit(harness);
            expect(harness.upserts).to.deep.equal([{ scope: 'all', name: 'KEEP_NAME', value: 'fresh', renameFrom: 'KEEP_NAME' }]);
        });

        it('refuses a rename onto another variable of the scope', async () => {
            const harness = createHarness({ all: ['FIRST', 'SECOND'] });
            await harness.section.show();
            click(q(harness, '[data-name="FIRST"] [data-action="edit"]'));
            q<HTMLInputElement>(harness, '.qaap-env-vars-name-input').value = 'SECOND';
            await submit(harness);
            expect(formStatus(harness)).to.match(/already exists/);
            expect(harness.upserts).to.deep.equal([]);
        });
    });

    describe('delete', () => {
        it('asks before deleting, and cancel keeps the variable', async () => {
            const harness = createHarness({ all: ['DOOMED'] });
            await harness.section.show();
            click(q(harness, '[data-name="DOOMED"] [data-action="delete"]'));
            expect(q(harness, '.qaap-env-vars-prompt-text').textContent).to.contain('Delete DOOMED?');
            click(q(harness, '[data-action="cancel-delete"]'));
            expect(harness.removes).to.deep.equal([]);
            expect(rowNames(harness)).to.deep.equal(['DOOMED']);
            expect(harness.section.node.querySelector('.qaap-env-vars-prompt')).to.equal(null);
        });

        it('deletes on confirm and shows the empty card again', async () => {
            const harness = createHarness({ all: ['DOOMED'] });
            await harness.section.show();
            click(q(harness, '[data-name="DOOMED"] [data-action="delete"]'));
            click(q(harness, '[data-action="confirm-delete"]'));
            await flush();
            expect(harness.removes).to.deep.equal([{ scope: 'all', name: 'DOOMED' }]);
            expect(q(harness, '.qaap-env-vars-title').textContent).to.equal('Variables · 0');
            expect(harness.section.node.querySelector('.qaap-env-vars-empty')).to.not.equal(null);
        });

        it('keeps the prompt and says why when the backend refuses', async () => {
            const harness = createHarness({ all: ['STUCK'] });
            await harness.section.show();
            click(q(harness, '[data-name="STUCK"] [data-action="delete"]'));
            harness.failNext.message = 'This variable no longer exists.';
            click(q(harness, '[data-action="confirm-delete"]'));
            await flush();
            expect(q(harness, '.qaap-env-vars-prompt .qaap-env-vars-form-status').textContent).to.equal('This variable no longer exists.');
        });
    });

    describe('list', () => {
        it('sorts by name and filters only beyond the search threshold', async () => {
            const few = createHarness({ all: ['b', 'A', 'c'] });
            await few.section.show();
            expect(rowNames(few)).to.deep.equal(['A', 'b', 'c']);
            expect(q<HTMLInputElement>(few, '.qaap-env-vars-search').hidden).to.equal(true);

            const names = Array.from({ length: MOBILE_WORK_HUB_ENV_VARS_SEARCH_THRESHOLD + 1 }, (_, index) => `VAR_${index}`);
            const many = createHarness({ all: [...names, 'DATABASE_URL'] });
            await many.section.show();
            const search = q<HTMLInputElement>(many, '.qaap-env-vars-search');
            expect(search.hidden).to.equal(false);
            search.value = 'database';
            search.dispatchEvent(new window.Event('input', { bubbles: true }));
            expect(rowNames(many)).to.deep.equal(['DATABASE_URL']);
            search.value = 'zzz';
            search.dispatchEvent(new window.Event('input', { bubbles: true }));
            expect(rowNames(many)).to.deep.equal([]);
            expect(q(many, '.qaap-env-vars-no-match').textContent).to.match(/No variable matches/);
        });
    });

    describe('scope', () => {
        it('offers All projects plus one entry per project and loads the chosen scope', async () => {
            const harness = createHarness({ all: ['SHARED'], 'github:acme/web': ['WEB_ONLY'] }, [{ scope: 'github:acme/web', label: 'web' }]);
            await harness.section.show();
            const select = q<HTMLSelectElement>(harness, '.qaap-env-vars-scope-select');
            expect(Array.from(select.options).map(option => [option.value, option.textContent])).to.deep.equal([['all', 'All projects'], ['github:acme/web', 'web']]);
            expect(q<HTMLElement>(harness, '.qaap-env-vars-note').hidden).to.equal(true);

            select.value = 'github:acme/web';
            select.dispatchEvent(new window.Event('change', { bubbles: true }));
            await flush();
            expect(harness.listCalls).to.deep.equal(['all', 'github:acme/web']);
            expect(rowNames(harness)).to.deep.equal(['WEB_ONLY']);
            expect(q<HTMLElement>(harness, '.qaap-env-vars-note').hidden).to.equal(false);
            expect(q(harness, '.qaap-env-vars-note').textContent).to.contain('override the All projects ones');

            click(q(harness, '.qaap-env-vars-add'));
            fill(harness, 'API_URL', 'https://project');
            await submit(harness);
            expect(harness.upserts).to.deep.equal([{ scope: 'github:acme/web', name: 'API_URL', value: 'https://project' }]);
        });

        it('maps Work Hub cards to one entry per repository, whatever their path', () => {
            const card = (id: string, name: string, extra: Record<string, unknown> = {}): never => ({ id, name, isCurrent: false, ...extra }) as never;
            const projects = toMobileWorkHubEnvVarsProjects([
                card('github:Acme/Web', 'web', { github: { owner: 'Acme', name: 'Web' } }),
                card('recent:file:///Users/me/.qaap/workspaces/users/_dev/acme/web', 'web (desktop clone)', { uri: { toString: () => 'file:///Users/me/.qaap/workspaces/users/_dev/acme/web' } }),
                card('github:acme/api', 'api', { github: { owner: 'acme', name: 'api' } }),
                card('ws:file:///tmp/scratch', 'scratch'),
            ]);
            expect(projects).to.deep.equal([{ scope: 'github:acme/api', label: 'api' }, { scope: 'github:acme/web', label: 'web' }]);
        });
    });

    describe('import .env', () => {
        const preview: QaapEnvVarImportResult = {
            applied: false,
            skippedLines: [4],
            entries: [
                { name: 'FRESH', status: 'new', line: 1 },
                { name: 'EXISTING', status: 'overwrite', line: 2 },
                { name: 'PATH', status: 'reserved', line: 3 },
            ],
        };

        it('previews new and overwritten names before anything is applied, then applies', async () => {
            const harness = createHarness({ all: ['EXISTING'] });
            harness.importResult.current = preview;
            await harness.section.show();
            click(q(harness, '.qaap-env-vars-import'));
            q<HTMLTextAreaElement>(harness, '.qaap-env-vars-import-text').value = 'FRESH=1\nEXISTING=2\nPATH=/x\nbroken\n';
            const primary = q<HTMLButtonElement>(harness, '.qaap-env-vars-import-primary');
            expect(primary.textContent).to.equal('Preview');
            click(primary);
            await flush();
            expect(harness.imports).to.deep.equal([{ scope: 'all', content: 'FRESH=1\nEXISTING=2\nPATH=/x\nbroken\n', apply: false }]);
            const entries = Array.from(harness.section.node.querySelectorAll<HTMLElement>('.qaap-env-vars-import-entry')).map(line => line.textContent);
            expect(entries).to.deep.equal(['FRESHNew', 'EXISTINGOverwrites', 'PATHReserved name']);
            expect(harness.section.node.querySelector('.qaap-env-vars-import-preview')!.textContent).to.contain('4');
            expect(primary.textContent).to.equal('Import 2');
            expect(rowNames(harness)).to.deep.equal(['EXISTING']);

            click(primary);
            await flush();
            expect(harness.imports[1]).to.deep.include({ scope: 'all', apply: true });
            expect(q<HTMLElement>(harness, '.qaap-env-vars-import-panel').hidden).to.equal(true);
            expect(harness.listCalls.length).to.be.greaterThan(1);
        });

        it('goes back to a preview when the text is edited after one', async () => {
            const harness = createHarness();
            harness.importResult.current = preview;
            await harness.section.show();
            click(q(harness, '.qaap-env-vars-import'));
            const text = q<HTMLTextAreaElement>(harness, '.qaap-env-vars-import-text');
            text.value = 'A=1';
            click(q(harness, '.qaap-env-vars-import-primary'));
            await flush();
            text.value = 'A=2';
            text.dispatchEvent(new window.Event('input', { bubbles: true }));
            expect(q(harness, '.qaap-env-vars-import-primary').textContent).to.equal('Preview');
            expect(harness.section.node.querySelectorAll('.qaap-env-vars-import-entry')).to.have.length(0);
        });

        it('discards a preview that arrives after the text or the scope changed', async () => {
            const harness = createHarness();
            harness.importResult.current = preview;
            await harness.section.show();
            click(q(harness, '.qaap-env-vars-import'));
            const text = q<HTMLTextAreaElement>(harness, '.qaap-env-vars-import-text');
            text.value = 'A=1';
            let release!: () => void;
            harness.importGate.current = new Promise<void>(resolve => { release = resolve; });
            click(q(harness, '.qaap-env-vars-import-primary'));
            text.value = 'A=2';
            text.dispatchEvent(new window.Event('input', { bubbles: true }));
            release();
            await flush();
            expect(harness.section.node.querySelectorAll('.qaap-env-vars-import-entry')).to.have.length(0);
            expect(q(harness, '.qaap-env-vars-import-primary').textContent).to.equal('Preview');
            harness.importGate.current = undefined;
            click(q(harness, '.qaap-env-vars-import-primary'));
            await flush();
            expect(harness.imports[1]).to.deep.equal({ scope: 'all', content: 'A=2', apply: false });
            expect(harness.section.node.querySelectorAll('.qaap-env-vars-import-entry')).to.have.length(3);
        });

        it('reads a .env file into the text area', async () => {
            const harness = createHarness();
            await harness.section.show();
            click(q(harness, '.qaap-env-vars-import'));
            const input = q<HTMLInputElement>(harness, 'input[type="file"]');
            Object.defineProperty(input, 'files', { value: [{ size: 12, text: async () => 'FROM_FILE=1\n' }] });
            input.dispatchEvent(new window.Event('change', { bubbles: true }));
            await flush();
            expect(q<HTMLTextAreaElement>(harness, '.qaap-env-vars-import-text').value).to.equal('FROM_FILE=1\n');
        });

        it('asks for text when there is none and shows backend errors inline', async () => {
            const harness = createHarness();
            await harness.section.show();
            click(q(harness, '.qaap-env-vars-import'));
            click(q(harness, '.qaap-env-vars-import-primary'));
            await flush();
            expect(q(harness, '.qaap-env-vars-import-panel .qaap-env-vars-form-status').textContent).to.match(/Paste the contents/);
            expect(harness.imports).to.deep.equal([]);
            q<HTMLTextAreaElement>(harness, '.qaap-env-vars-import-text').value = 'A=1';
            harness.failNext.message = 'The .env text is too large (limit: 512 KB).';
            click(q(harness, '.qaap-env-vars-import-primary'));
            await flush();
            expect(q(harness, '.qaap-env-vars-import-panel .qaap-env-vars-form-status').textContent).to.equal('The .env text is too large (limit: 512 KB).');
        });
    });
});
