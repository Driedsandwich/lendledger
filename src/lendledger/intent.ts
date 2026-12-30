// D1: message intent. Rules over patterns. An LLM may break a tie ONLY when rules disagree or none fire (engine.ts).
import type { Quote } from "../core";
import { quoteOf, sentences } from "./text";
import type { Intent } from "./types";
import { DAMAGE_SOURCE } from "./words";

interface Pattern {
  id: string;
  intent: Exclude<Intent, "other">;
  re: RegExp;
  /** "will return it by Friday" is a promise inside a borrow, not a return. */
  futureGuard?: boolean;
  /** "no need", "don't need" are not requests; "didn't take", "haven't returned" say it did not happen. */
  negationGuard?: boolean;
}

const PATTERNS: Pattern[] = [
  { id: "return_verb", intent: "return", futureGuard: true, negationGuard: true, re: /\b(?:returns?|returned|returning|gave back|giving back|brought (?:it )?back|bringing (?:it )?back|handed (?:it )?(?:back|over)|dropped (?:it |them )?(?:off|at|in))\b/gi },
  { id: "return_is_back", intent: "return", futureGuard: true, negationGuard: true, re: /\b(?:is|are|was|were)\s+back\b/gi },
  // "dropped the scope back at the lab", "put it back", "gave the tripod back": a verb of moving, then "back"
  { id: "return_moved_back", intent: "return", futureGuard: true, negationGuard: true, re: /\b(?:dropped|left|put|placed|kept|brought|bringing|gave|given|handed|sent|took|taken|carried|submitted)\b[^.!?\n,]{0,30}?\bback\b/gi },
  // "left it in the lab", "dropped the tripod at the office": a verb of leaving, then a place that is where the gear lives
  { id: "return_left_at_place", intent: "return", futureGuard: true, negationGuard: true, re: /\b(?:dropped|left|put|placed|kept|parked|stored|submitted|deposited)\b[^.!?\n,]{0,30}?\b(?:at|in|on|with)\s+(?:the\s+)?(?:lab|office|club ?room|cupboard|shelf|store ?room|locker|desk|reception|room)\b/gi },
  { id: "return_hinglish", intent: "return", futureGuard: true, negationGuard: true, re: /\bwapas\s+(?:kar|kiya|kardiya|de|diya|rakh|rakha|rakhi|laya|laye|la\s+diya)\b/gi },
  { id: "damage_words", intent: "damage_report", re: new RegExp(String.raw`\b(?:${DAMAGE_SOURCE})\b`, "gi") },
  { id: "borrow_verb", intent: "borrow_request", negationGuard: true, re: /\b(?:borrow(?:ing|ed)?|taking|take|need|needs|needed|want|wants|require[sd]?|reserve|chahiye|chahie|chaiye|lena hai|lene hai)\b/gi },
  { id: "borrow_can_i", intent: "borrow_request", re: /\bcan i (?:have|get|grab)\b/gi },
  { id: "borrow_my_loan", intent: "borrow_request", re: /\bmy (?:loan|borrow|request|booking|reservation)\b|\bloan (?:of|for)\b/gi },
  { id: "availability_question", intent: "availability_query", re: /\b(?:is|are|was|will|kya)\b[^.!?\n]{0,60}\b(?:free|available|khali)\b|\bwho(?:'s| has| is having| took)\b/gi },
];

const FUTURE_BEFORE = /(?:'ll|\bwill|\bshall|\bgonna|\bgoing to|\bto|\bpls|\bplease|\bkindly|\bcan|\bcould|\bwould|\bshould|\bmust|\bdon'?t|\bdo not)\s+(?:\w+\s+){0,2}$/i;
const FUTURE_AFTER_HINGLISH = /^\s*(?:dunga|dungi|denge|dunge|karunga|karungi|karenge|karege)\b/i;
// A negation just before the word ("no need", "don't need", "didn't take", "haven't returned").
// Only a small adverb may sit between the negation and the word ("don't really need", "haven't yet returned"): "no worries returned the
// scope" and "it's not damaged, returned it" are not negations of the return.
const NEGATION_BEFORE = /\b(?:don'?t|doesn'?t|didn'?t|do not|does not|did not|haven'?t|hasn'?t|hadn'?t|have not|has not|had not|wasn'?t|weren'?t|was not|were not|won'?t|will not|wouldn'?t|can'?t|cannot|couldn'?t|no|not|nahi|nahin|never)\s+(?:(?:yet|even|ever|really|still|actually|properly|fully|just|also|so)\s+)?$/i;
// The two kinds that are a statement about an event rather than a request: it did not happen, or the sender will do it later.
// ("don't need" and "no need" are neither: they are just not a request, and nothing needs to be asked.)
const DENIAL_BEFORE = /\b(?:didn'?t|did not|haven'?t|hasn'?t|hadn'?t|have not|has not|had not|wasn'?t|weren'?t|was not|were not|never)\s+(?:(?:yet|even|ever|really|still|actually|properly|fully|just|also|so)\s+)?$/i;
// "not returned yet" is a denial of a return; "do not need" must stay a plain non-request, so a bare "not" counts only before a return word
const DENIAL_RETURN_BEFORE = /\b(?:not|nahi|nahin)\s+(?:(?:yet|even|ever|really|still|actually|properly|fully|just|also|so)\s+)?$/i;
const PROMISE_BEFORE = /(?:'ll|\bwill|\bshall|\bgonna|\bgoing to|\bwanna)\s+(?:\w+\s+){0,2}$/i;

export interface IntentResult {
  intent: Intent;
  confidence: number;
  rule: string; // which rule produced the answer
  quotes: Quote[];
  fired: Intent[]; // every intent a pattern supported (before precedence)
  disagree: Intent[]; // set when rules disagree: the candidates an LLM tie-break may choose from
  /** intent is "other" only because a guard removed a borrow/return word: a promise or a denial, which is worth a question */
  guarded?: { kind: "promise" | "denied"; quote: Quote };
  /** sentences that ask about availability while another sentence carries the action: answered on the side, never part of the action */
  side_questions?: { start: number; end: number }[];
}

/**
 * Words that often mean "I put it back" without saying so. Only used when nothing else fired and an item is named:
 * then the message is asked back instead of being dropped silently.
 */
const WEAK_RETURN = /\b(?:dropped|left|put|placed|kept|gave|handed|deposited|submitted|parked|stored)\b/gi;
export function weakReturn(text: string): Quote | null {
  WEAK_RETURN.lastIndex = 0;
  for (const m of text.matchAll(WEAK_RETURN)) {
    const start = m.index ?? 0;
    const before = text.slice(Math.max(0, start - 40), start);
    if (FUTURE_BEFORE.test(before) || NEGATION_BEFORE.test(before)) continue;
    return quoteOf(text, start, start + m[0].length);
  }
  return null;
}

export function classifyIntent(raw: string): IntentResult {
  const text = raw.replace(/[\u2018\u2019]/g, "'"); // typographic apostrophes; same length, so offsets are unchanged
  const hits = new Map<Intent, Quote>();
  const allHits = new Map<Intent, Quote[]>();
  let guarded: IntentResult["guarded"];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    for (const m of text.matchAll(p.re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const before = text.slice(Math.max(0, start - 40), start);
      const hinglishFuture = FUTURE_AFTER_HINGLISH.test(text.slice(end, end + 15));
      if (p.futureGuard && (FUTURE_BEFORE.test(before) || hinglishFuture)) {
        if (!guarded && (PROMISE_BEFORE.test(before) || hinglishFuture)) guarded = { kind: "promise", quote: quoteOf(text, start, end) };
        continue;
      }
      if (p.negationGuard && NEGATION_BEFORE.test(before)) {
        if (!guarded && (DENIAL_BEFORE.test(before) || (p.intent === "return" && DENIAL_RETURN_BEFORE.test(before)))) guarded = { kind: "denied", quote: quoteOf(text, start, end) };
        continue;
      }
      // "I need to return it" is about a future return. "Need" alone would open a new loan.
      if (p.id === "borrow_verb" && /^(?:needs?|wants?)$/i.test(m[0]) && /^\s+to\s+return\b/i.test(text.slice(end))) {
        guarded = { kind: "promise", quote: quoteOf(raw, start, end) };
        continue;
      }
      if (!hits.has(p.intent)) hits.set(p.intent, quoteOf(text, start, end));
      allHits.set(p.intent, [...(allHits.get(p.intent) ?? []), quoteOf(text, start, end)]);
    }
  }
  const fired = [...hits.keys()];
  if (fired.length === 0) return { intent: "other", confidence: 0.5, rule: guarded ? "guarded_action_word" : "no_rule_fired", quotes: guarded ? [guarded.quote] : [], fired, disagree: [], guarded };

  // precedence between intents that normally travel together
  const remaining = new Set(fired);
  let reduced = false;
  // "dropped the scope back at the lab. also is the proj free sat?": the question is its own sentence. The action wins the
  // message; the question is answered beside it. (In the same sentence the old precedence below still applies.)
  const side: { start: number; end: number }[] = [];
  const actionHits = (["return", "borrow_request", "damage_report"] as Intent[]).flatMap((i) => allHits.get(i) ?? []);
  const asks = allHits.get("availability_query") ?? [];
  if (actionHits.length > 0 && asks.length > 0) {
    const sents = sentences(text);
    const at = (pos: number) => sents.findIndex((s) => pos >= s.start && pos < s.end);
    const actionSentences = new Set(actionHits.map((q) => at(q.start)));
    if (asks.every((q) => !actionSentences.has(at(q.start)))) {
      remaining.delete("availability_query");
      reduced = true;
      for (const i of new Set(asks.map((q) => at(q.start)))) side.push({ start: sents[i]!.start, end: sents[i]!.end });
    }
  }
  if (remaining.has("return") && remaining.has("damage_report")) {
    remaining.delete("damage_report"); // the damage words are read by D3 (condition), not D1
    reduced = true;
  }
  if (remaining.has("borrow_request") && remaining.has("availability_query")) {
    remaining.delete("availability_query"); // asking to borrow includes asking if it is free
    reduced = true;
  }
  if (remaining.size === 1) {
    const intent = [...remaining][0]!;
    return { intent, confidence: reduced ? 0.85 : 0.9, rule: reduced ? "single_intent_after_precedence" : "single_intent", quotes: [hits.get(intent)!], fired, disagree: [], side_questions: side };
  }
  return { intent: "other", confidence: 0.4, rule: "rules_disagree", quotes: [...remaining].map((i) => hits.get(i)!), fired, disagree: [...remaining] };
}
