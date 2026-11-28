// D1: message intent. Rules over patterns. An LLM may break a tie ONLY when rules disagree or none fire (engine.ts).
import type { Quote } from "../core";
import { quoteOf } from "./text";
import type { Intent } from "./types";

interface Pattern {
  id: string;
  intent: Exclude<Intent, "other">;
  re: RegExp;
  /** "will return it by Friday" is a promise inside a borrow, not a return. */
  futureGuard?: boolean;
  /** "no need", "don't need" are not requests. */
  negationGuard?: boolean;
}

const PATTERNS: Pattern[] = [
  { id: "return_verb", intent: "return", futureGuard: true, re: /\b(?:returns?|returned|returning|gave back|giving back|brought (?:it )?back|bringing (?:it )?back|handed (?:it )?(?:back|over)|dropped (?:it |them )?(?:off|at|in))\b/gi },
  { id: "return_is_back", intent: "return", futureGuard: true, re: /\b(?:is|are|was|were)\s+back\b/gi },
  { id: "return_hinglish", intent: "return", futureGuard: true, re: /\bwapas\s+(?:kar|kiya|kardiya|de|diya)\b/gi },
  { id: "damage_words", intent: "damage_report", re: /\b(?:broken|broke|damaged?|cracked|not working|stopped working|doesn'?t work|isn'?t working|faulty|malfunction\w*|kharab|toot gaya|tut gaya)\b/gi },
  { id: "borrow_verb", intent: "borrow_request", negationGuard: true, re: /\b(?:borrow(?:ing|ed)?|taking|take|need|needs|needed|want|wants|require[sd]?|reserve|chahiye|chahie|chaiye|lena hai|lene hai)\b/gi },
  { id: "borrow_can_i", intent: "borrow_request", re: /\bcan i (?:have|get|grab)\b/gi },
  { id: "borrow_my_loan", intent: "borrow_request", re: /\bmy loan\b|\bloan (?:of|for)\b/gi },
  { id: "availability_question", intent: "availability_query", re: /\b(?:is|are|was|will|kya)\b[^.!?\n]{0,60}\b(?:free|available|khali)\b|\bwho(?:'s| has| is having| took)\b/gi },
];

const FUTURE_BEFORE = /(?:'ll|\bwill|\bshall|\bgonna|\bgoing to|\bto|\bpls|\bplease|\bkindly|\bcan|\bcould|\bwould|\bshould|\bmust|\bdon'?t|\bdo not)\s+(?:\w+\s+){0,2}$/i;
const FUTURE_AFTER_HINGLISH = /^\s*(?:dunga|dungi|denge|dunge|karunga|karungi|karenge|karege)\b/i;
const NEGATION_BEFORE = /\b(?:don'?t|do not|no|not|nahi|never)\s+(?:\w+\s+)?$/i;

export interface IntentResult {
  intent: Intent;
  confidence: number;
  rule: string; // which rule produced the answer
  quotes: Quote[];
  fired: Intent[]; // every intent a pattern supported (before precedence)
  disagree: Intent[]; // set when rules disagree: the candidates an LLM tie-break may choose from
}

export function classifyIntent(text: string): IntentResult {
  const hits = new Map<Intent, Quote>();
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    for (const m of text.matchAll(p.re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const before = text.slice(Math.max(0, start - 40), start);
      if (p.futureGuard && (FUTURE_BEFORE.test(before) || FUTURE_AFTER_HINGLISH.test(text.slice(end, end + 15)))) continue;
      if (p.negationGuard && NEGATION_BEFORE.test(before)) continue;
      if (!hits.has(p.intent)) hits.set(p.intent, quoteOf(text, start, end));
    }
  }
  const fired = [...hits.keys()];
  if (fired.length === 0) return { intent: "other", confidence: 0.5, rule: "no_rule_fired", quotes: [], fired, disagree: [] };

  // precedence between intents that normally travel together
  const remaining = new Set(fired);
  let reduced = false;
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
    return { intent, confidence: reduced ? 0.85 : 0.9, rule: reduced ? "single_intent_after_precedence" : "single_intent", quotes: [hits.get(intent)!], fired, disagree: [] };
  }
  return { intent: "other", confidence: 0.4, rule: "rules_disagree", quotes: [...remaining].map((i) => hits.get(i)!), fired, disagree: [...remaining] };
}
