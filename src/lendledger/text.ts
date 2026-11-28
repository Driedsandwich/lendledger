// Text helpers for matching. Sender names are NEVER passed through these: names are compared as exact strings.
import type { Quote } from "../core";

export interface Tok {
  text: string; // lower-cased
  start: number;
  end: number;
}

export function tokenize(s: string): Tok[] {
  const out: Tok[] = [];
  // snake_case identifiers ("set_status", "mark_all_available") are one token: they are names in code, not the words "set" and "status"
  for (const m of s.matchAll(/[\p{L}\p{N}]+(?:_[\p{L}\p{N}]+)*/gu)) {
    const start = m.index ?? 0;
    out.push({ text: m[0].toLowerCase(), start, end: start + m[0].length });
  }
  return out;
}

/**
 * Quoted reply lines ("> Ananya: can I borrow the DSLR?") are somebody else's earlier words: context, not a new request
 * from the sender. They are blanked with spaces (same length, newlines kept) so every offset into the message stays valid
 * and no rule can read a request, a return or an approval out of them.
 */
export function maskQuoted(text: string): string {
  return text.replace(/^[^\S\n]*>+(?=[^\S\n]|$)[^\n]*/gm, (m) => " ".repeat(m.length)); // ">" or ">>" then a space or the end of the line: not the emoticon ">:("
}

/** Blanks (same length, newlines kept) the given ranges. */
export function maskRanges(text: string, ranges: { start: number; end: number }[]): string {
  const out = text.split(""); // UTF-16 units, like every other offset in the engine
  for (const r of ranges) for (let i = r.start; i < Math.min(r.end, out.length); i++) if (out[i] !== "\n") out[i] = " ";
  return out.join("");
}

/** Keeps only the given ranges, blanks the rest (same length, newlines kept). */
export function keepRanges(text: string, ranges: { start: number; end: number }[]): string {
  const out = text.split("");
  for (let i = 0; i < out.length; i++) if (out[i] !== "\n" && !ranges.some((r) => i >= r.start && i < r.end)) out[i] = " ";
  return out.join("");
}

/**
 * A message that starts with a forward label ("Forwarded", "Fwd:", "fwd from the other group:") and then carries text is
 * someone else's words passed on. It is not the sender's own request, even when it asks for an item.
 */
export function isForwardedWithBody(text: string): boolean {
  const m = /^\s*(?:forwarded(?: many times)?|fwd:?|forwarded message|fwd from [^:\n]{0,60}:)/i.exec(text);
  return !!m && text.slice(m[0].length).trim().length > 0;
}

/** Why a whole message carries no request of its own (quoted lines only, or only a "Forwarded" label), or null. */
export function contextOnlyReason(text: string): string | null {
  if (text.trim().length === 0) return null;
  if (maskQuoted(text).trim().length === 0) return "context line: quoted text only (a quote is not a new request)";
  if (/^\s*(?:forwarded(?: many times)?|fwd|fwd:|forwarded message)\s*[:!.]?\s*$/i.test(text)) return "context line: a forward label with no text of its own";
  return null;
}

export function quoteOf(source: string, start: number, end: number): Quote {
  return { text: source.slice(start, end), start, end };
}

export function sentences(s: string): { text: string; start: number; end: number }[] {
  const out: { text: string; start: number; end: number }[] = [];
  let start = 0;
  for (const m of s.matchAll(/[.!?\n]+/g)) {
    const end = (m.index ?? 0) + m[0].length;
    out.push({ text: s.slice(start, end), start, end });
    start = end;
  }
  if (start < s.length) out.push({ text: s.slice(start), start, end: s.length });
  return out.filter((x) => x.text.trim().length > 0);
}

/** Clauses split at , ; . ! ? and newlines (used to quote "one probe is missing" without the rest). */
export function clauseAround(s: string, index: number): { text: string; start: number; end: number } {
  let start = index;
  while (start > 0 && !/[,;.!?\n]/.test(s[start - 1]!)) start--;
  let end = index;
  while (end < s.length && !/[,;.!?\n]/.test(s[end]!)) end++;
  while (start < end && /\s/.test(s[start]!)) start++;
  while (end > start && /\s/.test(s[end - 1]!)) end--;
  return { text: s.slice(start, end), start, end };
}

/** Crude plural removal so "mics" meets "mic". Applied to both sides. */
export function stem(t: string): string {
  return t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t;
}

/** Optimal string alignment distance (insert, delete, replace, swap neighbours). */
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/**
 * Similarity of two tokens: 1 for the same word (after plural removal), 0.9 for one typo in a word of at least
 * five letters, otherwise 0. Short words never get fuzzy matching, so "kal", "tak", "kar" cannot hit "CRO" or "DMM".
 */
export function tokenSimilarity(a: string, b: string): number {
  const x = stem(a);
  const y = stem(b);
  if (x === y) return 1;
  if (x.length >= 5 && y.length >= 5 && editDistance(x, y) === 1) return 0.9;
  return 0;
}

// ---- look-alike letters: used ONLY to describe a suspicious name to the officer, never to match one ----
const CONFUSABLE: Record<string, string> = {
  а: "a", в: "b", е: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x", і: "i", ј: "j", ѕ: "s",
  Р: "P", А: "A", В: "B", Е: "E", К: "K", М: "M", Н: "H", О: "O", С: "C", Т: "T", Х: "X", У: "Y", І: "I",
  α: "a", ο: "o", ρ: "p", ν: "v", ι: "i", τ: "t", Α: "A", Β: "B", Ε: "E", Ι: "I", Κ: "K", Μ: "M", Ν: "N", Ο: "O", Ρ: "P", Τ: "T",
};

export function skeleton(name: string): string {
  return [...name.normalize("NFKC")].map((ch) => CONFUSABLE[ch] ?? ch).join("").toLowerCase();
}

export function scriptsIn(name: string): string[] {
  const found = new Set<string>();
  for (const ch of name) {
    if (/\p{Script=Latin}/u.test(ch)) found.add("Latin");
    else if (/\p{Script=Cyrillic}/u.test(ch)) found.add("Cyrillic");
    else if (/\p{Script=Greek}/u.test(ch)) found.add("Greek");
  }
  return [...found];
}
