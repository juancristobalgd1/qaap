// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import { JSDOM } from 'jsdom';
import {
    QAAP_AGENT_LIVE_STAGE_ID,
    QAAP_CANCEL_BROWSER_ACTION_SCRIPT,
    QAAP_COLLECT_INTERACTIVE_ELEMENTS_SCRIPT,
    boundQaapBrowserSnapshotText,
    buildQaapBrowserAgentAuraScript,
    buildQaapBrowserInteractScript,
    buildQaapBrowserProbeScript,
    resolveQaapPreviewRouteUrl,
    type QaapBrowserPreparedTarget,
} from './qaap-browser-agent-scripts';

describe('qaap-browser-agent-scripts', () => {

    describe('check / uncheck toggles', () => {
        const todoPage = (extra: string = ''): JSDOM => {
            const dom = new JSDOM(
                `<!doctype html><html><body>
                    <ul id="list">
                        <li><input type="checkbox"><span>Comprar leche</span><button>Borrar</button></li>
                        <li><input type="checkbox"><span>Probar QaaqDive</span><button>Borrar</button></li>
                    </ul>
                    <label><input type="checkbox" name="terms"> Acepto los términos</label>
                    ${extra}
                    <p id="count">Pendientes: 2</p>
                </body></html>`,
                { runScripts: 'outside-only' },
            );
            Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: true }), configurable: true });
            const rect = { left: 10, top: 10, right: 50, bottom: 30, width: 40, height: 20, x: 10, y: 10, toJSON: () => ({}) };
            dom.window.HTMLElement.prototype.getBoundingClientRect = () => rect as DOMRect;
            const boxes = Array.from(dom.window.document.querySelectorAll('#list input')) as HTMLInputElement[];
            for (const box of boxes) {
                box.addEventListener('change', () => {
                    dom.window.document.getElementById('count')!.textContent = `Pendientes: ${boxes.filter(b => !b.checked).length}`;
                });
            }
            return dom;
        };
        const run = async (dom: JSDOM, params: Parameters<typeof buildQaapBrowserInteractScript>[0]): Promise<QaapBrowserPreparedTarget> =>
            Promise.resolve(dom.window.eval(buildQaapBrowserInteractScript({ performClickInDom: true, fast: true, ...params }))) as Promise<QaapBrowserPreparedTarget>;

        it('cancels a pending cursor press without disabling the next one', async () => {
            const dom = todoPage();
            try {
                const box = dom.window.document.querySelector('input')!;
                const pending = run(dom, { action: 'check', target: 'Comprar leche' });
                dom.window.eval(QAAP_CANCEL_BROWSER_ACTION_SCRIPT);
                expect((await pending.catch(() => ({ ok: false }))).ok).to.equal(false);
                expect(box.checked).to.equal(false);
                expect((await run(dom, { action: 'check', target: 'Comprar leche' })).ok).to.equal(true);
                expect(box.checked).to.equal(true);
            } finally {
                dom.window.close();
            }
        });

        it('ticks the checkbox in the row whose text matches, and is idempotent', async () => {
            const dom = todoPage();
            try {
                const boxes = Array.from(dom.window.document.querySelectorAll('#list input')) as HTMLInputElement[];
                const first = await run(dom, { action: 'check', target: 'Comprar leche' });
                expect(first).to.include({ ok: true, checked: true, label: 'Comprar leche' });
                expect(first.unchanged).to.equal(undefined);
                expect(boxes.map(b => b.checked)).to.deep.equal([true, false]);
                expect(dom.window.document.getElementById('count')!.textContent).to.equal('Pendientes: 1');
                const again = await run(dom, { action: 'check', target: 'Comprar leche' });
                expect(again).to.include({ ok: true, checked: true, unchanged: true });
                expect(boxes[0].checked, 'a second check never toggles back').to.equal(true);
                expect(await run(dom, { action: 'uncheck', target: 'Comprar leche' })).to.include({ ok: true, checked: false });
                expect(await run(dom, { action: 'uncheck', target: 'Comprar leche' })).to.include({ ok: true, checked: false, unchanged: true });
            } finally {
                dom.window.close();
            }
        });

        it('resolves a checkbox by its own label or name', async () => {
            const dom = todoPage();
            try {
                const terms = dom.window.document.querySelector('input[name="terms"]') as HTMLInputElement;
                expect(await run(dom, { action: 'check', target: 'Acepto los términos' })).to.include({ ok: true, checked: true });
                expect(terms.checked).to.equal(true);
                expect(await run(dom, { action: 'uncheck', target: 'terms' })).to.include({ ok: true, checked: false });
                expect(terms.checked).to.equal(false);
            } finally {
                dom.window.close();
            }
        });

        it('fails clearly, listing the candidates, when the text is ambiguous or has no checkbox', async () => {
            const dom = todoPage('<div><span>Doble</span><input type="checkbox" aria-label="Opción A"><input type="checkbox" aria-label="Opción B"></div>');
            try {
                const ambiguous = await run(dom, { action: 'check', target: 'Doble' });
                expect(ambiguous.ok).to.equal(false);
                expect(ambiguous.error).to.contain('several checkboxes').and.contain('"Opción A"').and.contain('"Opción B"');
                const twoRows = await run(dom, { action: 'check', target: 'Borrar' });
                expect(twoRows.ok).to.equal(false);
                expect(twoRows.error).to.contain('Several rows match').and.contain('"Comprar leche"').and.contain('"Probar QaaqDive"');
                const none = await run(dom, { action: 'check', target: 'Pendientes: 2' });
                expect(none.ok).to.equal(false);
                expect(none.error).to.contain('No checkbox').and.contain('Checkboxes on the page');
            } finally {
                dom.window.close();
            }
        });

        it('keeps a click on row text as a click but adds a hint to use check', async () => {
            const dom = todoPage();
            try {
                const box = dom.window.document.querySelector('#list input') as HTMLInputElement;
                const click = await run(dom, { action: 'click', target: 'Comprar leche' });
                expect(click.ok).to.equal(true);
                expect(click.hint).to.contain('op "check"');
                expect(box.checked, 'the click is not redirected to the checkbox').to.equal(false);
                const button = await run(dom, { action: 'click', text: 'Acepto los términos' });
                expect(button.hint, 'a label is interactive: no hint').to.equal(undefined);
            } finally {
                dom.window.close();
            }
        });

        it('lists each row\'s checkbox with its row text and state', async () => {
            const dom = todoPage();
            try {
                (dom.window.document.querySelector('#list input') as HTMLInputElement).checked = true;
                const elements = dom.window.eval(QAAP_COLLECT_INTERACTIVE_ELEMENTS_SCRIPT) as Array<Record<string, unknown>>;
                const boxes = elements.filter(el => el.type === 'checkbox');
                expect(boxes.map(el => [el.text, el.checked])).to.deep.equal([
                    ['Comprar leche', true], ['Probar QaaqDive', false], ['Acepto los términos', false],
                ]);
                expect(new Set(boxes.map(el => el.selector)).size, 'distinct structural selectors').to.equal(3);
                const firstSelector = String(boxes[0].selector);
                expect(dom.window.document.querySelector(firstSelector)).to.equal(dom.window.document.querySelector('#list input'));
            } finally {
                dom.window.close();
            }
        });
    });

    describe('QAAP_COLLECT_INTERACTIVE_ELEMENTS_SCRIPT', () => {
        it('reports type and placeholder and never a password field\'s value', () => {
            const dom = new JSDOM(
                `<!doctype html><html><body>
                    <input name="todo" type="text" placeholder="Nueva tarea..." />
                    <input name="pw" type="password" value="hunter2" />
                    <button name="add">Añadir</button>
                </body></html>`,
                { runScripts: 'outside-only' },
            );
            dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10 }) as DOMRect;
            const elements = dom.window.eval(QAAP_COLLECT_INTERACTIVE_ELEMENTS_SCRIPT) as Array<Record<string, string>>;
            expect(elements[0]).to.include({ tag: 'input', type: 'text', placeholder: 'Nueva tarea...', text: 'Nueva tarea...' });
            expect(elements[1]).to.include({ tag: 'input', type: 'password', selector: 'input[name="pw"]' });
            expect(JSON.stringify(elements)).to.not.include('hunter2');
            expect(elements[2]).to.include({ tag: 'button', selector: 'button[name="add"]' }); // jsdom has no innerText
            dom.window.close();
        });
    });

    describe('resolveQaapPreviewRouteUrl', () => {
        it('preserves /qaap-preview/<id> prefix so app routes never escape to the Qaap shell', () => {
            expect(resolveQaapPreviewRouteUrl('http://127.0.0.1:41234/qaap-preview/abc123/', '/settings?tab=audio#top'))
                .to.equal('http://127.0.0.1:41234/qaap-preview/abc123/settings?tab=audio#top');
            expect(resolveQaapPreviewRouteUrl('http://127.0.0.1:41234/qaap-preview/abc123/nested/page', '/'))
                .to.equal('http://127.0.0.1:41234/qaap-preview/abc123/');
            expect(resolveQaapPreviewRouteUrl('https://app.qaap.dev/qaap-preview/abc123/old?x=1', '/play'))
                .to.equal('https://app.qaap.dev/qaap-preview/abc123/play');
        });

        it('preserves /qaap-dev/<port> prefix', () => {
            expect(resolveQaapPreviewRouteUrl('http://127.0.0.1:3000/qaap-dev/5173/home', '/about'))
                .to.equal('http://127.0.0.1:3000/qaap-dev/5173/about');
        });

        it('resolves root routes cleanly on isolated preview hosts', () => {
            expect(resolveQaapPreviewRouteUrl('https://xyz.preview.qaap.dev/old', '/dashboard?view=2'))
                .to.equal('https://xyz.preview.qaap.dev/dashboard?view=2');
            expect(resolveQaapPreviewRouteUrl('https://xyz.preview.qaap.dev/old', '/'))
                .to.equal('https://xyz.preview.qaap.dev/');
        });
    });

    describe('boundQaapBrowserSnapshotText', () => {
        it('collapses redundant whitespace and truncates over limit', () => {
            expect(boundQaapBrowserSnapshotText('  hello   world\n\n\nline 2  ')).to.equal('hello world\nline 2');
            expect(boundQaapBrowserSnapshotText('abcdefghij', 5)).to.equal('abcde…(truncated)');
        });
    });

    describe('live cursor + Apple Intelligence border stage', () => {
        function createMockPage(): JSDOM {
            const dom = new JSDOM(
                `<!doctype html><html><body>
                    <h1>Demo</h1>
                    <button id="go">Submit</button>
                    <input id="name" type="text" value="" />
                </body></html>`,
                { url: 'http://127.0.0.1:41234/qaap-preview/demo/', runScripts: 'outside-only' },
            );
            // Force reduced motion in unit tests so animation timers complete immediately.
            Object.defineProperty(dom.window, 'matchMedia', {
                value: () => ({ matches: true }),
                configurable: true,
            });
            for (const el of Array.from(dom.window.document.querySelectorAll('button, input'))) {
                el.getBoundingClientRect = () => ({
                    left: 120,
                    top: 180,
                    right: 260,
                    bottom: 220,
                    width: 140,
                    height: 40,
                    x: 120,
                    y: 180,
                    toJSON: () => ({}),
                });
            }
            return dom;
        }

        it('mounts Shadow DOM stage with Apple Intelligence border and glides cursor to click without polluting body text', async () => {
            const dom = createMockPage();
            try {
                let clicks = 0;
                dom.window.document.getElementById('go')!.addEventListener('click', () => { clicks++; });

                const script = buildQaapBrowserInteractScript({
                    action: 'click',
                    selector: '#go',
                    performClickInDom: true,
                });
                const result = await Promise.resolve(dom.window.eval(script)) as QaapBrowserPreparedTarget;
                expect(result.ok).to.equal(true);
                expect(result.performedInDom).to.equal(true);
                expect(clicks).to.equal(1);

                const stageHost = dom.window.document.getElementById(QAAP_AGENT_LIVE_STAGE_ID);
                expect(stageHost).to.not.equal(null);
                expect(stageHost!.getAttribute('aria-hidden')).to.equal('true');
                const shadow = stageHost!.shadowRoot!;
                expect(shadow).to.not.equal(null);
                expect(shadow.querySelector('.ai-border.is-active')).to.not.equal(null);
                expect(shadow.querySelector('.cursor-wrap.is-visible')).to.not.equal(null);
                expect(shadow.querySelector('.cursor-tag')?.textContent).to.equal('Click');
                // App body text must stay completely untouched by the Shadow DOM stage.
                expect(dom.window.document.body.textContent).to.not.include('Click');

                // Clearing aura removes active border state cleanly.
                dom.window.eval(buildQaapBrowserAgentAuraScript(false));
                expect(shadow.querySelector('.ai-border.is-active')).to.equal(null);
            } finally {
                dom.window.close();
            }
        });

        it('preserves text as input content for type and fill commands', async () => {
            const dom = createMockPage();
            try {
                const fillScript = buildQaapBrowserInteractScript({
                    action: 'fill',
                    selector: '#name',
                    text: 'Alice',
                    performClickInDom: true,
                });
                const fillRes = await Promise.resolve(dom.window.eval(fillScript)) as QaapBrowserPreparedTarget;
                expect(fillRes.ok).to.equal(true);
                expect((dom.window.document.getElementById('name') as HTMLInputElement).value).to.equal('Alice');

                const typeScript = buildQaapBrowserInteractScript({
                    action: 'type',
                    selector: '#name',
                    text: ' Smith',
                    performClickInDom: true,
                });
                const typeRes = await Promise.resolve(dom.window.eval(typeScript)) as QaapBrowserPreparedTarget;
                expect(typeRes.ok).to.equal(true);
                expect((dom.window.document.getElementById('name') as HTMLInputElement).value).to.equal('Alice Smith');
            } finally {
                dom.window.close();
            }
        });

        it('resolves semantic targets (label, placeholder, button text) with fast QaaqDive glide and probes assertions', async () => {
            const dom = new JSDOM(
                `<!doctype html><html><body>
                    <label for="email-input">Work Email</label>
                    <input id="email-input" type="email" placeholder="you@company.com" value="" />
                    <button id="save-btn" data-testid="save-account" title="Confirm registration">Create Account</button>
                    <div id="status" style="display:none">Account Ready</div>
                </body></html>`,
                { url: 'http://127.0.0.1:41234/qaap-preview/demo/signup', runScripts: 'outside-only' },
            );
            try {
                Object.defineProperty(dom.window, 'matchMedia', {
                    value: () => ({ matches: true }),
                    configurable: true,
                });
                const rect = { left: 40, top: 60, right: 200, bottom: 100, width: 160, height: 40, x: 40, y: 60, toJSON: () => ({}) };
                for (const el of Array.from(dom.window.document.querySelectorAll('label, input, button, div'))) {
                    el.getBoundingClientRect = () => rect;
                }
                const statusEl = dom.window.document.getElementById('status')!;
                dom.window.document.getElementById('save-btn')!.addEventListener('click', () => {
                    statusEl.style.display = 'block';
                });

                // Semantic fill by <label> text with fast: true reuses Qaaq's native cursor stage.
                const fillRes = await Promise.resolve(dom.window.eval(buildQaapBrowserInteractScript({
                    action: 'fill',
                    target: 'Work Email',
                    value: 'jc@qaap.dev',
                    performClickInDom: true,
                    fast: true,
                }))) as QaapBrowserPreparedTarget;
                expect(fillRes.ok).to.equal(true);
                expect((dom.window.document.getElementById('email-input') as HTMLInputElement).value).to.equal('jc@qaap.dev');
                expect(dom.window.document.getElementById(QAAP_AGENT_LIVE_STAGE_ID)).to.not.equal(null);

                for (const target of ['save-account', 'Confirm registration']) {
                    expect((dom.window.eval(buildQaapBrowserProbeScript({ target })) as { ok: boolean }).ok).to.equal(true);
                }
                const hover = await dom.window.eval(buildQaapBrowserInteractScript({
                    action: 'hover', target: 'save-account', fast: true,
                })) as QaapBrowserPreparedTarget;
                expect(hover.ok).to.equal(true);

                // Semantic click by visible button text.
                const clickRes = await Promise.resolve(dom.window.eval(buildQaapBrowserInteractScript({
                    action: 'click',
                    target: 'Create Account',
                    performClickInDom: true,
                    fast: true,
                }))) as QaapBrowserPreparedTarget;
                expect(clickRes.ok).to.equal(true);
                expect(clickRes.label).to.equal('Create Account');

                // Probe assertion verifies visible text + URL substring, and absent checks work cleanly.
                const okProbe = dom.window.eval(buildQaapBrowserProbeScript({
                    text: 'Account Ready',
                    urlIncludes: '/signup',
                    highlight: true,
                })) as { ok: boolean };
                expect(okProbe.ok).to.equal(true);

                const absentProbe = dom.window.eval(buildQaapBrowserProbeScript({
                    text: 'Error 500',
                    absent: true,
                })) as { ok: boolean };
                expect(absentProbe.ok).to.equal(true);

                const failProbe = dom.window.eval(buildQaapBrowserProbeScript({
                    target: 'Nonexistent Button',
                })) as { ok: boolean; error?: string };
                expect(failProbe.ok).to.equal(false);
                expect(failProbe.error).to.include('Nonexistent Button');
            } finally {
                dom.window.close();
            }
        });
    });
});
