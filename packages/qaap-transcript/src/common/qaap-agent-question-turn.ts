// *****************************************************************************
// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0
// *****************************************************************************

// A plain question ("why does the build fail?") is answered by reading and writing prose. Words such as
// "build" or "test" in it must not make the read-only answer look like unfinished work.
// Both checks are deliberately narrow: any doubt returns false, which keeps the previous verdict.

import { messageRequestsDevPreview } from '@theia/qaap-shared-core/lib/common/qaap-transcript-preview-offer';

/** Code and quoted text are material the user talks about, never the request itself. */
function stripQuotedMaterial(text: string): string {
    return text
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`[^`\n]*`/g, ' x ')
        .replace(/"[^"\n]*"|“[^”\n]*”|«[^»\n]*»/g, ' x ');
}

function stripAccents(text: string): string {
    return text.normalize('NFD').replace(/\p{Diacritic}/gu, '');
}

/** Words that make the message a request even when it is phrased as a question (accent-free, lower case). */
const REQUEST_PHRASE_RE = new RegExp('\\b(?:please|pls|plz|kindly|por favor|porfa|i need|i want|i\'d like|i would like|we need'
    + '|necesito|necesitamos|quiero|queremos|quisiera|me gustaria|let\'?s|vamos a|hay que|tienes que|debes|should be|needs? to'
    + '|tiene que|deberia (?:ser|estar)|make sure|asegurate|go ahead|adelante|how about|why not|why don\'?t (?:you|we)|por que no (?:\\w+(?:as|es|mos)|has|lo|la)'
    + '|(?:haven\'?t|didn\'?t|aren\'?t) you'
    + '|what about \\w+ing|se puede|es posible|is it possible|would it be possible|any chance|mind \\w+ing|te importa'
    + '|help me|ayudame|me ayudas)\\b');

/** "can you explain…" / "puedes decirme…" only ask for words; any other verb after them is a request. */
const POLITE_EXPLAIN_RE = new RegExp('\\b(?:(?:can|could|would|will) you|puedes|podrias|me puedes|me podrias)\\s+'
    + '(?=(?:explain|tell me|describe|clarify|summari[sz]e|explicar|explicarme|decirme|contarme|aclararme|resumirme)\\b)', 'g');
const MODAL_REQUEST_RE = new RegExp('\\b(?:(?:can|could|would|will) (?:you|u|we)\\b|puedes|podrias|puede|pueden|podemos|podriamos'
    + '|(?:can|could) (?:it|this|that|the \\w+) be\\b)');

const DO_VERBS_EN = 'fix|add|create|make|update|run|rerun|re-run|build|rebuild|test|debug|review|refactor|implement|install|deploy'
    + '|write|rewrite|change|remove|delete|drop|rename|move|replace|convert|upgrade|bump|revert|undo|commit|push|merge|open|send'
    + '|set|enable|disable|configure|generate|format|lint|apply|split|extract|migrate|verify|ensure|check|optimi[sz]e|clean'
    + '|improve|start|restart|stop|launch|execute|put|use|resolve|solve|patch|handle|show|give|investigate|look|find|search'
    + '|try|keep|continue|proceed|figure|prepare|publish|release|document|repair|correct|adjust|tweak|sort|take care|wire|port|sync|cover'
    + '|mock|mention|report|do (?:it|this|that|so)';
const DO_VERBS_ES = 'arregl\\w*|corrig\\w*|correg\\w*|solucion\\w*|resuelv\\w*|anad\\w*|agreg\\w*|crea(?:r|lo|la|me)?|cree|haz\\w*'
    + '|hacer(?:lo)?|ejecut\\w*|corre(?:r|lo|la)?|prueba(?:lo|la)?|probar|actualiz\\w*|instal\\w*|desplieg\\w*|despleg\\w*'
    + '|implement\\w*|genera(?:r|lo|la|me)?|mejora\\w*|cambia\\w*|quita\\w*|elimin\\w*|borra\\w*|refactoriz\\w*|revisa\\w*'
    + '|pon(?:er|lo|la|me)?|escrib\\w*|renombr\\w*|mueve\\w*|sube\\w*|abre\\w*|compil\\w*|configur\\w*|verific\\w*|comprueb\\w*'
    + '|mira|busca\\w*|usa(?:lo|la)?|inicia\\w*|arranca\\w*|levanta\\w*|lanza\\w*|optimiz\\w*|limpia\\w*|sigue|continua\\w*|dale'
    + '|muestra\\w*|ensena\\w*|investiga\\w*|repara\\w*|ajusta\\w*|modifica\\w*|reemplaza\\w*|sustituye\\w*';
/** A verb in imperative position: at the start of the message or of a clause. */
const IMPERATIVE_RE = new RegExp('(?:^|[.!?;:,(\\n—–]|\\s-\\s|\\b(?:and|then|also|but|so|y|e|luego|pero|despues|if not|if so|si no|otherwise|sino)\\b)'
    + '[\\s¿¡]*(?:(?:please|just|also|then|now|entonces|tambien|ahora|solo|lo|la)\\s+)*(?:' + DO_VERBS_EN + '|' + DO_VERBS_ES + ')\\b');
/** An order appended without punctuation ("why does it fail fix it") or an enclitic one ("arréglalo"). */
const APPENDED_ORDER_RE = new RegExp('(?<!\\b(?:to|i|we|you|they|it|he|she|should|would|can|could|does|did|do|not|will) )'
    + '\\b(?:fix|add|update|remove|create|change) (?:it|them)\\b'
    + '|\\b(?:arregla|corrige|anade|agrega|crea|cambia|quita|actualiza|ejecuta|borra|soluciona|implementa|instala)(?:lo|la|los|las|me)\\b');

const LEADING_FILLER_RE = /^(?:\s|[¿¡]|@[\w.-]+|(?:ok|okay|so|then|but|also|hey|hi|hello|hola|oye|pero|entonces|ademas|vale)\b[,:]?)+/;
const FOLLOW_UP_RE = /^(?:and|y)\b[\s,¿]*/;
/** Openers that ask even without a question mark. */
const PLAIN_QUESTION_RE = /^(?:why\b|how (?:do|does|did|is|are|can|would|much|many|come)\b|what(?:'s)?\b|where\b|which\b|who\b|por que\b)/;
/** Openers that are a question only with "?" ("when you finish…", "do the migration", "que no falle"). */
const MARKED_QUESTION_RE = new RegExp('^(?:when|how|is|are|am|was|were|does|did|do (?:we|i|you|they|the|these|those)|has|have|had'
    + '|can|could|should|would|will|any|explain|tell me|que|como|donde|cuando|cual|cuales|quien|cuanto|cuantos|hay|es|son|esta'
    + '|estan|funciona|tiene|tienen|se|puedo|explica|explicame|dime|cual es)\\b');
/** Accented Spanish question words ask even without "?". */
const ACCENTED_QUESTION_RE = /^(?:qué|cómo|dónde|cuál|cuáles|quién|cuánto|cuántos|por qué)(?![\p{L}])/u;
/** How-to forms that stay a question although they name the app or its dev server. */
const EXPLANATORY_RE = /^(?:why\b|what\b|how (?:do|does|should|would|come)\b|por que\b|como (?:se|funciona|puedo)\b)/;
const COURTESY_RE = /^(?:thanks?|thank you|thx|gracias|muchas gracias)[.!]*$/;

/** True when the message only asks: a question, with no order, polite request or trailing statement. */
export function isQuestionOnlyMessage(message: string | undefined): boolean {
    if (!message?.trim() || message.length > 2000) {
        return false;
    }
    const lower = stripQuotedMaterial(message.normalize('NFC')).toLowerCase().trim();
    if (lower.includes('```')) {
        return false;
    }
    const plain = stripAccents(lower);
    const withoutPoliteness = plain.replace(POLITE_EXPLAIN_RE, '');
    if (REQUEST_PHRASE_RE.test(withoutPoliteness) || MODAL_REQUEST_RE.test(withoutPoliteness)
        || IMPERATIVE_RE.test(withoutPoliteness) || APPENDED_ORDER_RE.test(withoutPoliteness)) {
        return false;
    }
    // The last sentence must be the question: "why is it slow? Optimize the query" stays a task.
    const sentences = lower.split(/(?<=[?!.;])\s+|\n+/).map(sentence => sentence.trim()).filter(sentence => sentence && !COURTESY_RE.test(sentence));
    const last = sentences[sentences.length - 1];
    if (!last) {
        return false;
    }
    let core = stripAccents(last).replace(LEADING_FILLER_RE, '');
    const followUp = FOLLOW_UP_RE.test(core);
    core = core.replace(FOLLOW_UP_RE, '').replace(LEADING_FILLER_RE, '');
    const marked = last.endsWith('?');
    const accented = ACCENTED_QUESTION_RE.test(last.replace(/^(?:\s|[¿¡]|(?:y|pero|entonces)\b)+/, ''));
    const asks = accented || PLAIN_QUESTION_RE.test(core) || (marked && (followUp || MARKED_QUESTION_RE.test(core)
        // "can you explain how X works?" reads as a question once the politeness is gone.
        || /^(?:(?:can|could|would|will) you|puedes|podrias|me puedes|me podrias)\s+(?:explain|tell me|describe|clarify|explicar|decirme|contarme|aclararme)/.test(core)));
    if (!asks) {
        return false;
    }
    // "how do I run the app?" wants an explanation; "where is the preview?" wants the preview.
    return !messageRequestsDevPreview(message) || EXPLANATORY_RE.test(core);
}

/** Shorter replies ("Looking.", "Ok.") are not an answer. */
const MIN_ANSWER_LENGTH = 20;
const ANNOUNCES_WORK_RE = new RegExp('\\b(?:let me(?! (?:know|explain|summari[sz]e|clarify))|i will(?! explain)|i\'ll(?! explain)'
    + '|i am going to|i\'m going to|going to (?:start|explore|check|look|figure|search|read)|need to (?:explore|check|understand|figure|look|read)'
    + '|start by (?:exploring|looking|checking|understanding)|let\'s|now i|next i|^(?:checking|looking (?:at|into)|searching|reading)'
    + '|voy a(?! explicar)|vamos a|dejame(?! (?:saber|explicar))|empezare|comenzare|empiezo por|ahora (?:voy|reviso|miro|busco)'
    + '|primero (?:voy|necesito|tengo que)|necesito (?:explorar|revisar|entender|comprobar|mirar)|a continuacion)\\b');
/** "If you want, I'll fix it" offers work instead of announcing it. */
const OFFER_RE = /\b(?:if you|si (?:quieres|quiere|prefieres|necesitas|te))\b/;

/** A closing paragraph of pure politeness says nothing about whether the answer before it is finished. */
const COURTESY_PARAGRAPH_RE = new RegExp('^(?:thanks?|thank you|gracias|hope (?:this|that) helps|let me know|feel free|espero que|avisame|dime si'
    + '|cualquier (?:duda|cosa)|quedo atent[oa])\\b[^.!?\n]*[.!?]*$');

/**
 * True when the closing text of a turn reads as a final answer: no paragraph announces work, and what is left
 * after the politeness does not stop mid-way.
 */
export function isFinalAnswerText(answer: string | undefined): boolean {
    const text = answer?.trim() ?? '';
    if (text.length < MIN_ANSWER_LENGTH) {
        return false;
    }
    // A code block stays as a placeholder, so "Change this:" followed by code is not a cut-off ending.
    const paragraphs = stripAccents(text.replace(/```[\s\S]*?```/g, '\n\nx\n\n').toLowerCase()).replace(/’/g, '\'')
        .split(/\n\s*\n/).map(paragraph => paragraph.trim()).filter(Boolean);
    if (paragraphs.some(paragraph => paragraph.split(/(?<=[.!?])\s+|\n+/)
        .some(sentence => ANNOUNCES_WORK_RE.test(sentence) && !OFFER_RE.test(sentence)))) {
        return false;
    }
    while (paragraphs.length && COURTESY_PARAGRAPH_RE.test(paragraphs[paragraphs.length - 1])) {
        paragraphs.pop();
    }
    const last = paragraphs[paragraphs.length - 1];
    return !!last && !/(?::|…|\.\.\.)$/.test(last);
}
