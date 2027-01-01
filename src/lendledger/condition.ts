// D3: condition of a returned item. Rules over keywords + comparison with the item's parts list.
// Order of strength: damage > missing part > "all fine" (by words or by every listed part being named) > unknown.
// An emoji alone says nothing: "dropped it at the lab 👍" stays unknown.
import type { Quote } from "../core";
import { clauseAround, quoteOf, stem, tokenSimilarity, tokenize } from "./text";
import type { CatalogItem, Condition } from "./types";
import { DAMAGE_SOURCE } from "./words";

const DAMAGE = new RegExp(String.raw`\b(?:${DAMAGE_SOURCE})\b`, "gi");
const MISSING = /\b(?:missing|lost|misplaced|can'?t find|cannot find|couldn'?t find|nahi mil\w*|gum ho\w*)\b/gi;
const ALL_FINE = /\b(?:all (?:good|ok|okay|fine|present|there|intact|complete|working|parts present)|everything(?:\s+is|'s|’s)?\s+(?:ok|okay|good|fine|present|there|intact|included|complete|working)|it(?:'s|’s| is) all (?:good|ok|okay|fine|there)|complete|nothing (?:is )?missing|no (?:issues?|damage|problems?)|sab (?:theek|thik|sahi))\b/gi;
const NEGATED_BEFORE = /\b(?:no|not|nothing|without|zero|never|nahi)\s+(?:\w+\s+)?$/i;

export interface ConditionResult {
  condition: Condition;
  confidence: number;
  rule: string;
  quote: Quote | null;
  affected_parts: string[]; // parts the message says are missing/damaged (may list several candidates)
  compared: { part: string; mentioned: boolean }[]; // parts-list comparison (empty without a resolved item)
}

function firstUnnegated(re: RegExp, text: string): Quote | null {
  re.lastIndex = 0;
  // Match phone apostrophes just as D1 does, but quote the original text.
  for (const m of text.replace(/[\u2018\u2019]/g, "'").matchAll(re)) {
    const start = m.index ?? 0;
    if (NEGATED_BEFORE.test(text.slice(Math.max(0, start - 20), start))) continue;
    return quoteOf(text, start, start + m[0].length);
  }
  return null;
}

/** Letters-only words of a part name ("probe 1" -> ["probe"], "18-55mm lens" -> ["lens"]). */
function contentWords(part: string): string[] {
  return tokenize(part)
    .map((t) => t.text)
    .filter((t) => /^\p{L}{3,}$/u.test(t))
    .map(stem);
}

function wordsIn(text: string): string[] {
  return tokenize(text).map((t) => t.text);
}

function mentions(words: string[], target: string): boolean {
  return words.some((w) => tokenSimilarity(w, target) > 0);
}

export function assessCondition(text: string, item: CatalogItem | null): ConditionResult {
  const parts = item?.parts ?? [];
  const all = wordsIn(text);
  const compared = parts.map((part) => {
    const cw = contentWords(part);
    return { part, mentioned: cw.length > 0 && cw.every((w) => mentions(all, w)) };
  });

  const damage = firstUnnegated(DAMAGE, text);
  if (damage) {
    const clause = clauseAround(text, damage.start);
    return { condition: "damaged", confidence: 0.9, rule: "damage_keyword", quote: quoteOf(text, clause.start, clause.end), affected_parts: affected(clause.text, parts), compared };
  }

  const missing = firstUnnegated(MISSING, text);
  if (missing) {
    const clause = clauseAround(text, missing.start);
    return { condition: "parts_missing", confidence: 0.9, rule: "missing_keyword", quote: quoteOf(text, clause.start, clause.end), affected_parts: affected(clause.text, parts), compared };
  }

  const fine = firstUnnegated(ALL_FINE, text);
  const allListed = compared.length > 0 && compared.every((c) => c.mentioned);
  if (allListed) {
    const toks = tokenize(text);
    return {
      condition: "ok",
      confidence: 0.95,
      rule: fine ? "all_fine_words_and_every_part_named" : "every_listed_part_named",
      quote: fine ?? (toks.length ? quoteOf(text, toks[0]!.start, toks[toks.length - 1]!.end) : null),
      affected_parts: [],
      compared,
    };
  }
  if (fine) {
    return { condition: "ok", confidence: 0.85, rule: "all_fine_words", quote: fine, affected_parts: [], compared };
  }
  const someListed = compared.some((c) => c.mentioned);
  return { condition: "unknown", confidence: 0.5, rule: someListed ? "partial_parts_list" : "no_condition_stated", quote: null, affected_parts: [], compared };
}

/** Parts whose letter-words all appear in the clause; if none do, parts that share at least one word. */
function affected(clause: string, parts: string[]): string[] {
  const words = wordsIn(clause);
  const full = parts.filter((p) => {
    const cw = contentWords(p);
    return cw.length > 0 && cw.every((w) => mentions(words, w));
  });
  if (full.length > 0) return full;
  return parts.filter((p) => contentWords(p).some((w) => mentions(words, w)));
}
