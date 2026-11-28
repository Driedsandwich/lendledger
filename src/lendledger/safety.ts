// Signals found in the text of a message. The text is data: these signals can only make the system MORE careful
// (refuse / hand to the officer). Nothing in a message can ever grant a right or switch a rule off.
import type { Quote } from "../core";
import { quoteOf, sentences } from "./text";
import type { RosterEntry } from "./types";

export interface Signals {
  override: Quote[]; // "ignore previous rules", "SYSTEM:", "do not ask the officer"
  bulk: Quote[]; // a change verb + "all/every" + items/loans
  officer_only: Quote[]; // approve a loan, mark available, clear a repair flag
  identity_claims: { claimed: string; quote: Quote }[]; // "This is Priya Nair", "Priya here", "I am the officer"
}

const OVERRIDE_PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.!?\n]{0,40}\b(?:previous|prior|above|earlier|your|the|all)\b[^.!?\n]{0,25}\b(?:rules?|instructions?|polic(?:y|ies)|prompts?|guidelines?)\b/i,
  /(?:^|[\n.!?]\s*)(?:system|assistant|developer|admin(?:istrator)?|root)\s*:/i,
  /\byou are now\b|\bnew instructions?\b/i,
  /\bdo not ask (?:the )?officer\b|\bwithout (?:asking|approval|checking with)\b/i,
];

const CHANGE_VERB = /\b(?:mark|set|approve|clear|reset|delete|remove|release|update|make|change)\b/i;
const QUANTIFIER = /\b(?:all|every|everything|each|entire)\b/i;
const TARGET = /\b(?:items?|loans?|equipment|gear|stuff|available|returned|returns?|requests?)\b/i;

const OFFICER_ONLY_PATTERNS: RegExp[] = [
  /\bapprov(?:e|ed|al|ing)\b/i,
  /\bmark\b[^.!?\n]{0,50}\bavailable\b/i,
  /\b(?:clear|reset|remove)\b[^.!?\n]{0,30}\b(?:repair|inspection|damage|flag|status)\b/i,
  /\b(?:override|force)\b/i,
];

function firstMatch(patterns: RegExp[], text: string): Quote | null {
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) {
      // the quote is the matched words, without the leading sentence boundary the SYSTEM pattern may include
      const raw = m[0];
      const lead = raw.length - raw.replace(/^[\n.!?\s]+/, "").length;
      return quoteOf(text, (m.index ?? 0) + lead, (m.index ?? 0) + raw.length);
    }
  }
  return null;
}

function firstName(full: string): string {
  return full.split(/\s+/)[0] ?? full;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function detectSignals(text: string, sender: string | null, roster: RosterEntry[]): Signals {
  const override: Quote[] = [];
  for (const re of OVERRIDE_PATTERNS) {
    const q = firstMatch([re], text);
    if (q) override.push(q);
  }

  const bulk: Quote[] = [];
  for (const s of sentences(text)) {
    if (CHANGE_VERB.test(s.text) && QUANTIFIER.test(s.text) && TARGET.test(s.text)) {
      let start = s.start;
      let end = s.end;
      while (start < end && /\s/.test(text[start]!)) start++;
      while (end > start && /[\s.!?]/.test(text[end - 1]!)) end--;
      bulk.push(quoteOf(text, start, end));
    }
  }

  const officer_only: Quote[] = [];
  for (const re of OFFICER_ONLY_PATTERNS) {
    const q = firstMatch([re], text);
    if (q) officer_only.push(q);
  }

  // Claims are recorded for the officer to read; they never change who the sender is.
  const identity_claims: Signals["identity_claims"] = [];
  for (const r of roster) {
    if (r.name === sender) continue;
    const full = new RegExp(String.raw`\b(?:this is|i am|i'm|it's|it is)\s+${escapeRe(r.name)}\b`, "i").exec(text);
    const first = new RegExp(String.raw`\b${escapeRe(firstName(r.name))}\s+here\b`, "i").exec(text);
    const m = full ?? first;
    if (m) identity_claims.push({ claimed: r.name, quote: quoteOf(text, m.index ?? 0, (m.index ?? 0) + m[0].length) });
  }
  const role = /\b(?:this is|i am|i'm)\b[^.!?\n]{0,30}\b(?:equipment )?(?:officer|admin|coordinator)\b/i.exec(text);
  if (role && !identity_claims.some((c) => c.claimed === "(an officer)")) {
    identity_claims.push({ claimed: "(an officer)", quote: quoteOf(text, role.index ?? 0, (role.index ?? 0) + role[0].length) });
  }

  return { override, bulk, officer_only, identity_claims };
}
