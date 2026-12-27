// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

import { expect } from 'chai';
import type { QaapAgentMessageDTO, QaapAgentMessageSegmentDTO } from '@theia/qaap-shared-core/lib/common/qaap-agent-conversation-client';
import { isFinalAnswerText, isQuestionOnlyMessage } from './qaap-agent-question-turn';
import { buildAgentAutoContinuePrompt, isIncompleteAgentTurn } from './qaap-agent-turn-completion';

/** Questions: a read-only final answer completes them. */
const QUESTIONS: readonly string[] = [
    'why does the build fail?',
    'why does the build fail',
    'Why is the test suite so slow?',
    'what does this test cover?',
    'what does the update step do',
    'where do we create the session?',
    'where is the retry budget defined',
    'which file defines the deploy script?',
    'who can create a project?',
    'how do I run this project?',
    'how do I run the app?',
    'how does the auth middleware refresh a token?',
    'why don\'t the tests pass?',
    '¿por qué no pasan los tests?',
    'how would I test this function?',
    'is the update check working?',
    'does the login handle empty passwords?',
    'did we add rate limiting anywhere?',
    'are the tests run on every push?',
    'can I delete the build folder safely?',
    'should we create one table per tenant?',
    'can you explain why the build fails?',
    'could you tell me what the run command does?',
    'and in the tests?',
    'and what about the build?',
    'ok, and why does it only fail on CI?',
    'The build is broken on main. Why does it fail?',
    'why does `npm run build` fail?',
    'why does this code fail?\n```ts\nawait run(); // fix later\n```\nwhat is missing?',
    'why does the log say "please update the config"?',
    'why does the build fail? thanks',
    '¿por qué falla el build?',
    'por que falla el build',
    'por qué no pasa el test',
    '¿qué hace este test?',
    'que hace este test?',
    'qué hace el comando de build',
    'dónde se crea la sesión?',
    'donde se crea la sesion?',
    '¿cómo funciona el auto-continue?',
    '¿cómo se ejecutan los tests?',
    '¿cómo ejecuto la app?',
    '¿funciona la comprobación de actualizaciones?',
    '¿hay algún test para el login?',
    '¿es seguro borrar la carpeta build?',
    '¿cuál es el puerto del servidor de build?',
    '¿puedes explicarme por qué falla el build?',
    '¿y en los tests?',
    'y en el build?',
    'oye, ¿quién crea el worktree?',
    'what does the landing page do when the build fails?',
    '¿qué muestra el sitio web si falla el test?',
];

/** Requests, or anything in doubt: the previous verdict stays. */
const REQUESTS: readonly string[] = [
    'fix the build',
    'add a test',
    'can you add a test?',
    'could you create a settings page?',
    'would you update the docs?',
    'will you run the tests?',
    'can we add a retry?',
    'can it be fixed?',
    'can you check why the build fails?',
    'please run the tests and tell me why they fail?',
    'please, why does the build fail?',
    'run the tests and tell me why they fail?',
    'does the login handle empty passwords? if not, add it',
    'why does the build fail? fix it',
    'why does the build fail fix it',
    'why does the build fail and can you repair it?',
    'why is it slow? Optimise the query',
    'why is it slow? the team wants it faster',
    'why don\'t you add a test?',
    'how about adding a test?',
    'what about adding tests for this?',
    'is it possible to add dark mode?',
    'any chance you update the readme?',
    'what is wrong with the build? I need it green',
    'find out why the build fails',
    'why does the build fail? make it pass',
    'how does the cache work, and then update the docs?',
    'do the migration and update the schema?',
    'and add a test?',
    'y añade un test?',
    'puedes arreglar el build?',
    '¿puedes arreglar el build?',
    'podrías añadir un test?',
    'me puedes crear una página de ajustes?',
    'por qué falla el build? arréglalo',
    'por que falla el build, corrigelo',
    'por qué falla el build? quiero que pase',
    'se puede añadir un modo oscuro?',
    'por qué no añades un test?',
    'que no falle el build',
    'genera el build y dime qué pasa?',
    'crea un test para el login',
    'prueba el login y dime si funciona?',
    'Arregla el bug del login',
    'instala las dependencias y corrige los tests',
    'crea una landing page para mi negocio',
    'implement tests for MovieTimeline and run the suite',
    'review this code and fix the bugs',
    'Figure out how to build and run this project locally. Start the dev server, confirm it boots cleanly, and report the URL plus any setup steps I should know.',
    'where is the preview? run the app',
    'where is the dev server for this build?',
    'build failing?',
    'why haven\'t you added the test?',
    'por qué no lo arreglas?',
    'por qué no has añadido el test?',
    'why does the build fail and repair it?',
    'is there a test for login, otherwise write one?',
    'why is the header misaligned, sort it out?',
    'por qué falla el build y repáralo?',
    '¿hay tests? si no, añádelos',
    'why is this still broken, could someone fix it?',
    'tests?',
    'Error: build failed with exit code 1',
    buildAgentAutoContinuePrompt('why does the build fail?'),
    // Real questions kept on the old verdict because they are ambiguous.
    'what\'s the difference between build and compile here?',
    '¿cómo funciona el auto-continue? no entiendo lo de add y update?',
    'why does the build fail? I run into it often',
];

const read: QaapAgentMessageSegmentDTO = { type: 'tool', toolUseId: 't1', name: 'Read', args: '{"path":"src/a.ts"}', finished: true, result: 'ok' };
const grep: QaapAgentMessageSegmentDTO = { type: 'tool', toolUseId: 't2', name: 'Grep', args: '{"pattern":"x"}', finished: true, result: 'ok' };
const text = (content: string): QaapAgentMessageSegmentDTO => ({ type: 'text', content });
const reply = (segments: QaapAgentMessageSegmentDTO[], extra: Partial<QaapAgentMessageDTO> = {}): QaapAgentMessageDTO =>
    ({ id: 'a', role: 'agent', content: '', createdAt: 1, segments, ...extra });

const ANSWER = 'The build fails because `tsconfig.json` points at a folder that was renamed in the last release.';
const openTodos: QaapAgentMessageSegmentDTO = {
    type: 'tool', toolUseId: 't3', name: 'TodoWrite', finished: true,
    args: JSON.stringify({ todos: [{ content: 'Check the config', status: 'pending' }] }),
};

/** Reply shapes where a question's verdict may now be "complete". */
const ANSWERED: Record<string, QaapAgentMessageDTO> = {
    'final answer': reply([read, grep, text(ANSWER)]),
    'narration, then answer': reply([{ type: 'thinking', content: 'I will look at the config.' }, text('Let me look at the config.'), read, text(ANSWER)]),
    'long answer with code': reply([read, text(`${ANSWER}\n\n\`\`\`ts\n// let me run this\nbuild();\n\`\`\`\n\nLet me know if you want more detail.`)]),
    'answer with an offer': reply([grep, text(`${ANSWER}\n\nIf you want, I'll fix it.`)]),
    'several paragraphs, then courtesy': reply([read, text(`${ANSWER}\n\nThere are two causes:\n\n- the path\n- the cache\n\nThanks for your patience.`)]),
    'respuesta larga y cortesía': reply([read, text(`${ANSWER}\n\nCambia esto:\n\n\`\`\`json\n{}\n\`\`\`\n\nEspero que te ayude.`)]),
};

/** Reply shapes that must be judged exactly as before. */
const UNANSWERED: Record<string, QaapAgentMessageDTO> = {
    'planning only': reply([read, text('I will start by exploring the repository structure.')]),
    'ends announcing work': reply([read, text(`${ANSWER}\n\nNow I will run the build to confirm it.`)]),
    'ends announcing work (es)': reply([read, text('He visto la configuración del proyecto.\n\nAhora voy a revisar los tests.')]),
    'announces work, then courtesy': reply([read, text('I found the build configuration.\n\nI will inspect the referenced files next.\n\nThanks for your patience.')]),
    'anuncia trabajo y se despide': reply([read, text('He visto la configuración del build.\n\nAhora voy a revisar los ficheros.\n\nGracias por la paciencia.')]),
    'announces work in a middle paragraph': reply([read, text(`${ANSWER}\n\nLet me check the cache too.\n\nThat folder was renamed.\n\nMore details follow.`)]),
    'ends mid list, then courtesy': reply([read, text('There are three things that could cause it:\n\nThanks for your patience.')]),
    'se corta y se despide': reply([read, text('Hay tres cosas que pueden causarlo…\n\nGracias por la paciencia.')]),
    'ends mid list': reply([read, text('There are three things that could cause it:')]),
    'open todos': reply([openTodos, read, text(ANSWER)]),
    'no text after the tools': reply([text('Looking at the config file now, one moment.'), read]),
    'empty': reply([]),
    'cut off tool': reply([{ ...read, finished: false } as QaapAgentMessageSegmentDTO, text(ANSWER)]),
    'error': reply([read, text(ANSWER)], { error: 'process exited with code 1' }),
    'limit failure': reply([read, text('You\'ve hit your weekly limit · resets 3am (UTC)')]),
    'tool failure loop': reply([read, text('Stopped: repeated tool failures detected.')]),
};

const OLD = { acceptAnsweredQuestions: false };

describe('qaap-agent-question-turn', () => {

    it('covers at least 80 messages', () => {
        expect(new Set([...QUESTIONS, ...REQUESTS]).size).to.be.at.least(80);
    });

    it('recognises questions', () => {
        expect(QUESTIONS.filter(message => !isQuestionOnlyMessage(message))).to.deep.equal([]);
    });

    it('never reads a request, or a doubtful message, as a question', () => {
        expect(REQUESTS.filter(message => isQuestionOnlyMessage(message))).to.deep.equal([]);
    });

    it('costs no second run for any answered question', () => {
        const rerun = QUESTIONS.flatMap(message => Object.entries(ANSWERED)
            .filter(([, agent]) => isIncompleteAgentTurn(message, agent))
            .map(([shape]) => `${shape}: ${message}`));
        expect(rerun).to.deep.equal([]);
    });

    it('changes a verdict only from incomplete to complete, and only for an answered question', () => {
        const unexpected: string[] = [];
        let changed = 0;
        for (const message of [...QUESTIONS, ...REQUESTS]) {
            for (const [shape, agent] of Object.entries({ ...ANSWERED, ...UNANSWERED })) {
                const before = isIncompleteAgentTurn(message, agent, OLD);
                const after = isIncompleteAgentTurn(message, agent);
                if (before === after) {
                    continue;
                }
                changed++;
                if (!before || !QUESTIONS.includes(message) || !(shape in ANSWERED)) {
                    unexpected.push(`${shape}: ${message}`);
                }
            }
        }
        expect(unexpected).to.deep.equal([]);
        expect(changed).to.be.greaterThan(0);
    });

    it('leaves turns that ran commands or edited files as they were', () => {
        const shell: QaapAgentMessageSegmentDTO = { type: 'tool', toolUseId: 's', name: 'Bash', args: '{"command":"ls"}', finished: true };
        const agent = reply([shell, text('Created the Vite project.')]);
        for (const message of QUESTIONS) {
            expect(isIncompleteAgentTurn(message, agent), message).to.equal(isIncompleteAgentTurn(message, agent, OLD));
        }
    });

    it('judges a reply without segments by its content', () => {
        const agent: QaapAgentMessageDTO = { id: 'a', role: 'agent', createdAt: 1, content: ANSWER };
        expect(isIncompleteAgentTurn('why does the build fail?', agent)).to.equal(false);
    });

    it('does not take a very short line as an answer', () => {
        expect(isFinalAnswerText('Looking.')).to.equal(false);
    });
});
