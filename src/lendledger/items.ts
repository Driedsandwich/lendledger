// D2: which item(s) does the message name? Structured matcher over the catalog's names and aliases only.
//
//  - Each alias phrase is scored by the share of its (weighted) words that the message contains.
//    A word that appears in the aliases of several items ("canon", "kit", "mic", "rode") is generic and weighs 0.1;
//    a word that only one item has weighs 1. So "the kit" scores both kits low and equal, while "arduino kit" is
//    decided by "arduino".
//  - An item counts as NAMED when its score is >= 0.5. Several named items = several mentions (split into separate
//    decisions). If two items are named by the same words, that is ambiguity, not two items.
//  - Confidence of a mention = its score minus the best score of any item that is NOT named. A tie means 0.
//  - Only the catalog's names and aliases are used: not the parts list, not who holds what, not the sender.
//    (Using the holder would "fix" an unclear message by guessing; the officer should see those.)
import type { Quote } from "../core";
import { quoteOf, stem, tokenSimilarity, tokenize } from "./text";
import type { CatalogItem } from "./types";

export const NAMED_THRESHOLD = 0.5;
const GENERIC_WEIGHT = 0.1;
const MAX_ITEMS_PER_MESSAGE = 4;

export interface ItemIndex {
  items: CatalogItem[];
  weight: Map<string, number>;
  phrases: { item_id: string; phrase: string; tokens: string[] }[];
}

export function buildIndex(items: CatalogItem[]): ItemIndex {
  const owners = new Map<string, Set<string>>();
  const phrases: ItemIndex["phrases"] = [];
  for (const item of items) {
    for (const phrase of [item.name, ...item.aliases]) {
      const tokens = tokenize(phrase)
        .map((t) => stem(t.text))
        .filter((t) => t.length >= 2 || /\d/.test(t));
      if (tokens.length === 0) continue;
      phrases.push({ item_id: item.id, phrase, tokens });
      for (const t of tokens) {
        if (!owners.has(t)) owners.set(t, new Set());
        owners.get(t)!.add(item.id);
      }
    }
  }
  const weight = new Map<string, number>();
  for (const [t, set] of owners) weight.set(t, set.size >= 2 ? GENERIC_WEIGHT : 1);
  return { items, weight, phrases };
}

interface Scored {
  item_id: string;
  score: number;
  phrase: string;
  tokenIdx: number[]; // message tokens that carried the match
  start: number;
  end: number;
}

function scoreItems(text: string, index: ItemIndex): Scored[] {
  const toks = tokenize(text);
  const best = new Map<string, Scored>();
  for (const p of index.phrases) {
    let got = 0;
    let total = 0;
    const idx: number[] = [];
    for (const pt of p.tokens) {
      const w = index.weight.get(pt) ?? 1;
      total += w;
      let bestSim = 0;
      let bestI = -1;
      toks.forEach((mt, i) => {
        if (mt.text.length < 2 && !/\d/.test(mt.text)) return;
        const sim = tokenSimilarity(mt.text, pt);
        if (sim > bestSim) {
          bestSim = sim;
          bestI = i;
        }
      });
      if (bestSim > 0) {
        got += w * bestSim;
        idx.push(bestI);
      }
    }
    const score = total > 0 ? got / total : 0;
    const cur = best.get(p.item_id);
    if (!cur || score > cur.score) {
      const spanToks = idx.map((i) => toks[i]!);
      best.set(p.item_id, {
        item_id: p.item_id,
        score,
        phrase: p.phrase,
        tokenIdx: idx,
        start: spanToks.length ? Math.min(...spanToks.map((t) => t.start)) : 0,
        end: spanToks.length ? Math.max(...spanToks.map((t) => t.end)) : 0,
      });
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.item_id.localeCompare(b.item_id));
}

export interface ItemMention {
  item_id: string;
  score: number;
  margin: number;
  matched_phrase: string;
  quote: Quote;
}

export interface Candidate {
  item_id: string;
  score: number;
  quote: Quote | null;
}

export interface Resolution {
  mentions: ItemMention[]; // empty when nothing could be decided
  unresolved: null | "no_item_named" | "only_generic_words" | "ambiguous" | "too_many_items";
  candidates: Candidate[]; // what the officer or the sender can pick from
  margin: number; // top-1 minus top-2 (0 when tied); the confidence of an unresolved decision
}

/** A catalog id written out ("I10", "i10") is an exact reference: it needs no scoring. */
function explicitIds(text: string, index: ItemIndex): ItemMention[] {
  // Only an id that is plainly a code (letters AND digits, like I10) counts. An owner's catalog may use "1", "2" or a plain word as an id:
  // then "for 2 days" must not become a reference to item 2.
  const byId = new Map(index.items.filter((i) => /\p{L}/u.test(i.id) && /\p{N}/u.test(i.id)).map((i) => [i.id.toLowerCase(), i.id]));
  const out: ItemMention[] = [];
  for (const t of tokenize(text)) {
    const id = byId.get(t.text);
    if (id && !out.some((m) => m.item_id === id)) out.push({ item_id: id, score: 1, margin: 1, matched_phrase: id, quote: quoteOf(text, t.start, t.end) });
  }
  return out;
}

export function resolveItems(text: string, index: ItemIndex): Resolution {
  const byName = resolveByName(text, index);
  const ids = explicitIds(text, index);
  if (ids.length === 0) return byName;
  const names = byName.mentions.filter((m) => !ids.some((x) => x.item_id === m.item_id));
  const mentions = [...ids, ...names].slice(0, MAX_ITEMS_PER_MESSAGE);
  return { mentions, unresolved: null, candidates: mentions.map((m) => ({ item_id: m.item_id, score: m.score, quote: m.quote })), margin: Math.min(...mentions.map((m) => m.margin)) };
}

function resolveByName(text: string, index: ItemIndex): Resolution {
  const ranked = scoreItems(text, index);
  const named = ranked.filter((r) => r.score >= NAMED_THRESHOLD);
  const cand = (r: Scored): Candidate => ({ item_id: r.item_id, score: round(r.score), quote: r.tokenIdx.length ? quoteOf(text, r.start, r.end) : null });

  if (named.length === 0) {
    const top = ranked[0];
    const close = ranked.filter((r) => r.score >= 0.05 && top && top.score - r.score <= 0.15).slice(0, 4);
    return {
      mentions: [],
      unresolved: top && top.score >= 0.05 ? "only_generic_words" : "no_item_named",
      candidates: close.map(cand),
      margin: top ? round(top.score - (ranked[1]?.score ?? 0)) : 0,
    };
  }

  // two items named by the same words are ambiguous, not two items
  const accepted: Scored[] = [];
  for (const n of named) {
    const clash = accepted.find((a) => a.tokenIdx.some((i) => n.tokenIdx.includes(i)));
    if (!clash) {
      accepted.push(n);
    } else if (clash.score - n.score < 0.2) {
      return { mentions: [], unresolved: "ambiguous", candidates: [clash, n].map(cand), margin: round(Math.abs(clash.score - n.score)) };
    }
  }
  if (accepted.length > MAX_ITEMS_PER_MESSAGE) {
    return { mentions: [], unresolved: "too_many_items", candidates: accepted.map(cand), margin: 0 };
  }
  const acceptedIds = new Set(accepted.map((a) => a.item_id));
  const others = ranked.filter((r) => !acceptedIds.has(r.item_id));
  const bestOther = others[0]?.score ?? 0;
  return {
    mentions: accepted.map((a) => ({
      item_id: a.item_id,
      score: round(a.score),
      margin: round(a.score - bestOther),
      matched_phrase: a.phrase,
      quote: quoteOf(text, a.start, a.end),
    })),
    unresolved: null,
    candidates: accepted.map(cand),
    margin: round(Math.min(...accepted.map((a) => a.score)) - bestOther),
  };
}

// ---- how many did the sender ask for? ----
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, both: 2, couple: 2, pair: 2, dono: 2 };
const PAIR_WORDS = new Set(["both", "couple", "pair", "dono"]);
const NUMBER_NOT_COUNT_BEFORE = new Set(["by", "at", "till", "until", "til", "before", "after", "from", "around", "to", "on", "room", "floor", "gate", "hall", "lab", "table", "seat", "no", "number", "rack", "shelf", "bay", "box", "locker", "bag", "slot", "bin", "version", "v", "model", "gen", "generation", "mk", "mark"]);
// words that may sit between the number and the thing: "2 of the tripods", "two big tripods"
const QUANTITY_FILLER = new Set(["of", "the", "our", "your", "my", "these", "those", "big", "small", "spare", "extra", "more", "other", "new", "old", "separate", "different"]);

/**
 * The count the sender put in front of the item they named ("need 2 tripods", "two of the lapel mics", "a couple of tripods", "x2 tripod"),
 * or 1 when there is none. Only the words just before the item count; a number that belongs to a time ("for 2 days, the tripod") does not.
 */
export function requestedQuantity(text: string, itemStart: number, itemEnd: number = itemStart, o: { single?: boolean } = {}): number {
  const after = /^\s*(?:x|×)\s?(\d{1,2})\b/i.exec(text.slice(itemEnd)); // "tripod x2"
  if (after) return Number(after[1]);
  const before = tokenize(text.slice(0, itemStart));
  let i = before.length - 1;
  let hops = 0;
  while (i >= 0 && hops < 3) {
    const t = before[i]!.text;
    const fromWord = NUMBER_WORDS[t];
    const x = /^x(\d{1,2})$/.exec(t) ?? /^(\d{1,2})x$/.exec(t);
    const n = /^\d{1,2}$/.test(t) ? Number(t) : x ? Number(x[1]) : fromWord;
    if (n !== undefined) {
      // "both", "a couple of", "a pair of" count the item only when it is the one item of the message ("both the tripod and the dslr" is two items)
      if (PAIR_WORDS.has(t) && !o.single) return 1;
      // "by 5, the tripod", "room 3 projector": a number that names a time or a place is not a count
      const prev = before[i - 1]?.text;
      if (prev !== undefined && NUMBER_NOT_COUNT_BEFORE.has(prev)) return 1;
      return n;
    }
    if (!QUANTITY_FILLER.has(t)) break;
    i--;
    hops++;
  }
  return 1;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
