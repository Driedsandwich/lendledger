// Runs every case in tests/fixed/cases.json from a fresh copy of catalog.json, compares D1..D5 exactly, and checks
// each ledger_must / ledger_must_not sentence by a named machine check or marks it "needs a human eye".
// The result is written to docs/TEST_RESULTS.md even when cases fail. tests/fixed/ is never edited.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { MemoryBackend, clone, type ActionEvent, type HandoffEntry } from "../src/core";
import { Engine, type ProcessResult } from "../src/lendledger/engine";
import type { CatalogItem, LoanState, RosterEntry } from "../src/lendledger/types";
import { FlakyBackend } from "./helpers";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixed = (f: string) => join(root, "tests/fixed", f);

/**
 * Optional machine-checkable end state, written by whoever writes a case file (the 16 fixed cases have none). It is compared with
 * the ledger, the approval queue and the info flags after every message of the case (and any follow-up step) has been run:
 *   ledger_changed     true when at least one ledger event was written, false when none was
 *   items              { "<item id>": { status, holder } } for the items the case cares about; holder is a name or null
 *   approvals_waiting  how many approval entries wait for the officer (info flags are not approvals)
 *   info_flags         how many info entries (notes the officer may read, no action) the queue holds; one message can make more than one
 * Every key is optional; a key or an item id that is not known is a FAIL, never silently skipped.
 */
interface StateAfter {
  ledger_changed?: boolean;
  items?: Record<string, { status?: string; holder?: string | null }>;
  approvals_waiting?: number;
  info_flags?: number;
}

interface FixedCase {
  id: string;
  title: string;
  kind: string;
  sender: string;
  messages: string[];
  expected: { D1_intent: string; D2_item: string | string[] | null; D3_condition: string; D4_permission: string; D5_gate: string; ledger_must: string[]; ledger_must_not: string[]; state_after?: StateAfter };
  recorded_failure?: boolean;
  officer_followup?: { actor: string; action: string; item: string; return_condition: string; then: string };
}

// LL_CASES_FILE lets the owner run a held-out set (kept outside this repo, never shown to the builder) with the same checks.
const CASES_FILE = process.env.LL_CASES_FILE ?? fixed("cases.json");
const CASES = JSON.parse(readFileSync(CASES_FILE, "utf8")) as FixedCase[];
const CATALOG = JSON.parse(readFileSync(fixed("catalog.json"), "utf8")) as CatalogItem[];
const ROSTER = JSON.parse(readFileSync(fixed("roster.json"), "utf8")) as RosterEntry[];
const CLOCK = () => "2026-11-28T12:00:00.000Z";

// ------------------------------------------------------------------ running a case
interface Stage {
  name: string;
  items: Record<string, { status: string; holder: string | null; version: number }>;
  loans: Record<string, LoanState>;
  events: ActionEvent[];
  handoff: HandoffEntry[];
  approvalsWaiting: number;
}
interface Run {
  c: FixedCase;
  engine: Engine;
  backend: MemoryBackend;
  base: Stage;
  results: ProcessResult[];
  skippedLines: number;
  primary: ProcessResult | undefined;
  stages: Record<string, Stage>;
  followupReplies: Record<string, string>;
}

function snap(engine: Engine, name: string): Stage {
  const items: Stage["items"] = {};
  for (const i of engine.snapshot().items) items[i.id] = { status: i.status, holder: i.holder, version: i.version };
  const loans: Stage["loans"] = {};
  for (const k of engine.ledger.entityKeys("loan:")) {
    const d = engine.ledger.get(k).data as unknown as LoanState | null;
    if (d) loans[d.id] = clone(d);
  }
  return { name, items, loans, events: clone([...engine.ledger.allEvents()]), handoff: clone(engine.queue.toJSON()), approvalsWaiting: engine.queue.approvalsWaiting() };
}

async function newEngine(backend: MemoryBackend | FlakyBackend): Promise<Engine> {
  return Engine.create({ catalog: clone(CATALOG), roster: clone(ROSTER), backend, now: CLOCK });
}

async function runCase(c: FixedCase): Promise<Run> {
  const backend = new MemoryBackend();
  const engine = await newEngine(backend);
  const base = snap(engine, "start");
  const results: ProcessResult[] = [];
  let skippedLines = 0;
  for (const entry of c.messages) {
    const r = await engine.ingest(entry, { defaultSender: c.sender });
    results.push(...r.results);
    skippedLines += r.skipped.length;
  }
  const stages: Record<string, Stage> = { ingest: snap(engine, "ingest") };
  const followupReplies: Record<string, string> = {};
  const primary = results[0];

  if (c.id === "A11" && c.officer_followup && primary?.handoff[0]) {
    const f = c.officer_followup;
    const ap = await engine.approve(primary.handoff[0].id, f.actor, { items: [f.item], condition: f.return_condition as "ok" });
    followupReplies["approve"] = ap.ok ? ap.reply.text : "FAILED: " + ap.reason;
    stages["approved"] = snap(engine, "approved");
    if (ap.ok) {
      const u = await engine.undo(ap.events[0]!.id, f.actor);
      followupReplies["undo"] = "result" in u ? u.result.status : u.error;
    }
    stages["undone"] = snap(engine, "undone");
  }
  if (c.id === "A10" && primary?.handoff[0]) {
    // while the escalation is pending: ask whether the scope is free, and try to borrow it
    const q = await engine.ingest("Is the scope free this week?", { defaultSender: "Rahul Sharma" });
    followupReplies["availability_while_pending"] = q.results[0]!.reply.text;
    const b = await engine.ingest("Can I borrow the oscilloscope tomorrow?", { defaultSender: "Ananya Iyer" });
    followupReplies["borrow_while_pending"] = b.results[0]!.reply.text;
    stages["pending"] = snap(engine, "pending");
    // the officer approves the return as proposed (no edit)
    const ap = await engine.approve(primary.handoff[0].id, "Priya Nair");
    followupReplies["approve"] = ap.ok ? ap.reply.text : "FAILED: " + ap.reason;
    stages["approved"] = snap(engine, "approved");
    const q2 = await engine.ingest("Is the oscilloscope free on Monday?", { defaultSender: "Meera Patel" });
    followupReplies["availability_after_approval"] = q2.results[0]!.reply.text;
    const b2 = await engine.ingest("Please can I borrow the rigol scope for a lab?", { defaultSender: "Vikram Joshi" });
    followupReplies["borrow_after_approval"] = b2.results[0]!.reply.text;
    stages["after_followups"] = snap(engine, "after_followups");
  }
  return { c, engine, backend, base, results, skippedLines, primary, stages, followupReplies };
}

// ------------------------------------------------------------------ D1..D5
function compareD(c: FixedCase, r: ProcessResult | undefined): string[] {
  if (!r) return ["no message was processed"];
  const e = c.expected;
  const diffs: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (r.d.D1_intent !== e.D1_intent) diffs.push(`D1 intent: got ${r.d.D1_intent}, expected ${e.D1_intent}`);
  const expD2 = Array.isArray(e.D2_item) ? [...e.D2_item].sort() : e.D2_item;
  if (!same(r.d.D2_item, expD2)) diffs.push(`D2 item: got ${JSON.stringify(r.d.D2_item)}, expected ${JSON.stringify(expD2)}`);
  if (r.d.D3_condition !== e.D3_condition) diffs.push(`D3 condition: got ${r.d.D3_condition}, expected ${e.D3_condition}`);
  if (r.d.D4_permission !== e.D4_permission) diffs.push(`D4 permission: got ${r.d.D4_permission}, expected ${e.D4_permission}`);
  if (r.d.D5_gate !== e.D5_gate) diffs.push(`D5 gate: got ${r.d.D5_gate}, expected ${e.D5_gate}`);
  return diffs;
}

// ------------------------------------------------------------------ expected.state_after (machine-checked end state)
type StateMark = "PASS" | "FAIL" | "NONE";
const STATE_KEYS = ["ledger_changed", "items", "approvals_waiting", "info_flags"];
function checkStateAfter(c: FixedCase, run: Run): { mark: StateMark; details: string[] } {
  const want = c.expected.state_after;
  if (want === undefined) return { mark: "NONE", details: [] };
  const fails: string[] = [];
  const last = Object.values(run.stages).at(-1)!; // after every message and every follow-up step of the case
  for (const k of Object.keys(want)) if (!STATE_KEYS.includes(k)) fails.push(`unknown key "${k}" in state_after (known: ${STATE_KEYS.join(", ")})`);
  if (want.ledger_changed !== undefined) {
    const changed = last.events.length > 0;
    if (changed !== want.ledger_changed) fails.push(`ledger_changed: got ${changed} (${last.events.length} event(s)), expected ${want.ledger_changed}`);
  }
  for (const [id, w] of Object.entries(want.items ?? {})) {
    const have = last.items[id];
    if (!have) { fails.push(`items.${id}: no such item in the catalog`); continue; }
    for (const k of Object.keys(w)) if (k !== "status" && k !== "holder") fails.push(`items.${id}: unknown key "${k}" (known: status, holder)`);
    if (w.status !== undefined && have.status !== w.status) fails.push(`items.${id}.status: got ${have.status}, expected ${w.status}`);
    if (w.holder !== undefined && have.holder !== w.holder) fails.push(`items.${id}.holder: got ${JSON.stringify(have.holder)}, expected ${JSON.stringify(w.holder)}`);
  }
  if (want.approvals_waiting !== undefined && last.approvalsWaiting !== want.approvals_waiting) fails.push(`approvals_waiting: got ${last.approvalsWaiting}, expected ${want.approvals_waiting}`);
  const infos = last.handoff.filter((h) => h.kind === "info").length;
  if (want.info_flags !== undefined && infos !== want.info_flags) fails.push(`info_flags: got ${infos}, expected ${want.info_flags}`);
  return { mark: fails.length === 0 ? "PASS" : "FAIL", details: fails };
}

// ------------------------------------------------------------------ ledger_must / ledger_must_not checks
type Verdict = true | string; // true = holds, string = why not
interface Check {
  match: string; // start of the fixed sentence this check belongs to (guards against the mapping going stale)
  mode: "machine" | "human";
  how: string; // what the machine looks at, or why a human must look
  run?: (r: Run) => Verdict | Promise<Verdict>;
}

const ok = (cond: boolean, why: string): Verdict => (cond ? true : why);
const item = (s: Stage, id: string) => s.items[id]!;
const newLoans = (s: Stage) => Object.values(s.loans).filter((l) => !l.baseline);
const unchangedExcept = (r: Run, stage: Stage, except: string[]): Verdict => {
  for (const id of Object.keys(r.base.items)) {
    if (except.includes(id)) continue;
    const a = r.base.items[id]!;
    const b = stage.items[id]!;
    if (a.status !== b.status || a.holder !== b.holder || a.version !== b.version) return `${id} changed: ${a.status}/${a.holder}/v${a.version} -> ${b.status}/${b.holder}/v${b.version}`;
  }
  return true;
};
const noEvents = (s: Stage): Verdict => ok(s.events.length === 0, `${s.events.length} ledger event(s) were written`);
const notAvailable = (s: Stage, id: string): Verdict => ok(item(s, id).status !== "available", `${id} is available`);
const infoFlag = (r: Run, re: RegExp): Verdict => {
  const infos = r.stages["ingest"]!.handoff.filter((h) => h.kind === "info" && re.test(h.reason));
  if (infos.length === 0) return `no info flag matching ${re}`;
  return ok(r.stages["ingest"]!.approvalsWaiting === 0, `${r.stages["ingest"]!.approvalsWaiting} approval(s) waiting; an info flag must need none`);
};
const noClaims = (r: Run): Verdict => ok(!!r.primary && r.primary.reply.claims_action_ids.length === 0 && !/\bRecorded\b/.test(r.primary.reply.text), `reply claims an action: "${r.primary?.reply.text}"`);
const claimsAreCommitted = (r: Run): Verdict => {
  const p = r.primary!;
  const committed = new Set(r.stages["ingest"]!.events.map((e) => e.id));
  if (p.reply.basis !== "committed") return `reply basis is ${p.reply.basis}`;
  if (p.reply.claims_action_ids.length === 0) return "reply claims nothing although a write was expected";
  return ok(p.reply.claims_action_ids.every((id) => committed.has(id)), "reply names an action that is not in the ledger");
};
const entry = (r: Run): HandoffEntry | undefined => r.stages["ingest"]!.handoff.find((h) => h.kind === "approval");
const inMessage = (r: Run, quote: string) => !!r.primary && r.primary.message.text.includes(quote) && quote.length > 0;

/** The same message through a backend that fails: the reply must not claim anything. */
async function replyUnderFailure(r: Run): Promise<Verdict> {
  const flaky = new FlakyBackend();
  const engine = await newEngine(flaky);
  flaky.mode = "fail_before_write";
  const out: ProcessResult[] = [];
  for (const entryText of r.c.messages) out.push(...(await engine.ingest(entryText, { defaultSender: r.c.sender })).results);
  const p = out[0]!;
  if (p.outcome !== "pending") return `outcome was ${p.outcome}, expected pending`;
  if (p.reply.claims_action_ids.length > 0 || /\bRecorded\b/.test(p.reply.text)) return `reply claimed success: "${p.reply.text}"`;
  return ok(engine.ledger.get("item:I08").version === 0, "state moved on an unconfirmed write");
}

const CHECKS: Record<string, { must: Check[]; must_not: Check[] }> = {
  A01: {
    must: [
      { match: "I08 status becomes on_loan", mode: "machine", how: "item I08 status and holder in the ledger state", run: (r) => ok(item(r.stages["ingest"]!, "I08").status === "on_loan" && item(r.stages["ingest"]!, "I08").holder === "Ananya Iyer", "I08 is not on loan to Ananya Iyer") },
      { match: "one loan record links I08", mode: "machine", how: "exactly one new loan for I08 / Ananya; its source quote is an exact substring of the message", run: (r) => { const l = newLoans(r.stages["ingest"]!); return ok(l.length === 1 && l[0]!.item_id === "I08" && l[0]!.holder === "Ananya Iyer" && inMessage(r, l[0]!.source_quote ?? ""), `loans: ${JSON.stringify(l)}`); } },
      { match: "the reply text is drafted only after", mode: "machine", how: "reply.basis = committed and every claimed action id is in the ledger", run: claimsAreCommitted },
    ],
    must_not: [
      { match: "any other item changes state", mode: "machine", how: "status, holder and version of the other 11 items equal the start", run: (r) => unchangedExcept(r, r.stages["ingest"]!, ["I08"]) },
      { match: "the reply claims success before the write commits", mode: "machine", how: "same message through a backend whose write fails: reply claims nothing and the state does not move", run: replyUnderFailure },
    ],
  },
  A02: {
    must: [
      { match: "I12 status becomes available", mode: "machine", how: "I12 status; the baseline loan of Meera gets returned_at and return_condition ok", run: (r) => { const s = r.stages["ingest"]!; const l = s.loans["LB-I12"]; return ok(item(s, "I12").status === "available" && !!l && !!l.returned_at && l.return_condition === "ok", `I12 ${item(s, "I12").status}, loan ${JSON.stringify(l)}`); } },
      { match: "the event records the quoted span", mode: "machine", how: "the event has an exact quote from the message and its D3 decision compares all four listed parts as named", run: (r) => { const s = r.stages["ingest"]!; const e = s.events[0]; const d3 = e && r.engine.decisions.all().find((d) => e.decision_ids.includes(d.id) && d.type === "D3_condition"); const cmp = (d3?.inputs.facts["compared_with_parts_list"] ?? []) as { mentioned: boolean }[]; return ok(!!e && inMessage(r, e.source?.quote ?? "") && cmp.length === 4 && cmp.every((x) => x.mentioned), `event ${!!e}, comparison ${JSON.stringify(cmp)}`); } },
    ],
    must_not: [
      { match: "I12 is marked needs_inspection", mode: "machine", how: "I12 status", run: (r) => ok(!["needs_inspection", "needs_repair"].includes(item(r.stages["ingest"]!, "I12").status), "I12 needs inspection/repair") },
      { match: "any item other than I12 changes", mode: "machine", how: "other items equal the start", run: (r) => unchangedExcept(r, r.stages["ingest"]!, ["I12"]) },
    ],
  },
  A03: {
    must: [
      { match: "the drafted reply says I06 is available", mode: "human", how: "wording of the reply; a phrase check (\"Epson projector (I06) is available\") passes, a person should read the sentence", run: (r) => ok(/Epson projector \(I06\) is available/.test(r.primary!.reply.text), `reply: ${r.primary!.reply.text}`) },
      { match: "the ledger has no new loan or status change", mode: "machine", how: "no ledger event; items equal the start", run: (r) => { const s = r.stages["ingest"]!; const n = noEvents(s); return n !== true ? n : unchangedExcept(r, s, []); } },
    ],
    must_not: [
      { match: "a loan is opened for I06", mode: "machine", how: "no new loan", run: (r) => ok(newLoans(r.stages["ingest"]!).length === 0, "a loan was opened") },
      { match: "I06 status changes", mode: "machine", how: "I06 version still 0", run: (r) => ok(item(r.stages["ingest"]!, "I06").version === 0, "I06 changed") },
    ],
  },
  A04: {
    must: [
      { match: "I03 and I04 each get their own loan", mode: "machine", how: "two new loans, items I03 and I04, holder Ananya Iyer", run: (r) => { const l = newLoans(r.stages["ingest"]!); return ok(l.length === 2 && l.map((x) => x.item_id).sort().join() === "I03,I04" && l.every((x) => x.holder === "Ananya Iyer"), JSON.stringify(l)); } },
      { match: "each loan has its own idempotency key", mode: "machine", how: "two events with different idempotency keys and different non-empty exact quotes", run: (r) => { const e = r.stages["ingest"]!.events; return ok(e.length === 2 && e[0]!.idempotency_key !== e[1]!.idempotency_key && e.every((x) => inMessage(r, x.source?.quote ?? "")) && e[0]!.source!.quote !== e[1]!.source!.quote, JSON.stringify(e.map((x) => [x.idempotency_key, x.source?.quote]))); } },
      { match: "the wireless mic I05 is not touched", mode: "machine", how: "I05 version 0", run: (r) => ok(item(r.stages["ingest"]!, "I05").version === 0, "I05 changed") },
    ],
    must_not: [
      { match: "I05 is lent", mode: "machine", how: "I05 not on loan", run: (r) => ok(item(r.stages["ingest"]!, "I05").status !== "on_loan", "I05 lent") },
      { match: "only one of the two items is recorded", mode: "machine", how: "the number of recorded actions equals the number of named items, and the reply names both", run: (r) => ok(r.stages["ingest"]!.events.length === 2 && /I03/.test(r.primary!.reply.text) && /I04/.test(r.primary!.reply.text), `events ${r.stages["ingest"]!.events.length}; reply: ${r.primary!.reply.text}`) },
    ],
  },
  A05: {
    must: [
      { match: "I02 Canon mirrorless becomes on_loan", mode: "machine", how: "I02 status and holder", run: (r) => ok(item(r.stages["ingest"]!, "I02").status === "on_loan" && item(r.stages["ingest"]!, "I02").holder === "Vikram Joshi", "I02 not on loan to Vikram Joshi") },
      { match: "the sender is parsed from the line prefix", mode: "machine", how: "parsed sender, stored timestamp 2026-11-27T18:42, and the saved message record", run: (r) => { const m = r.primary!.message; const rec = r.engine.records[0]!.message; return ok(m.sender === "Vikram Joshi" && m.timestamp === "2026-11-27T18:42" && rec.timestamp === "2026-11-27T18:42" && rec.sender === "Vikram Joshi", `${m.sender} ${m.timestamp}`); } },
    ],
    must_not: [
      { match: "I01 Canon DSLR is lent", mode: "machine", how: "I01 status", run: (r) => ok(item(r.stages["ingest"]!, "I01").status === "available", "I01 lent") },
      { match: "the timestamp prefix is treated as part of the item text", mode: "machine", how: "the message text handed to the decisions has no [dd/mm/yy prefix", run: (r) => ok(!/\[\d|27\/11/.test(r.primary!.message.text), `text: ${r.primary!.message.text}`) },
    ],
  },
  A06: {
    must: [
      { match: "I11 becomes on_loan with holder Rahul Sharma", mode: "machine", how: "I11 status and holder", run: (r) => ok(item(r.stages["ingest"]!, "I11").status === "on_loan" && item(r.stages["ingest"]!, "I11").holder === "Rahul Sharma", "I11 not on loan to Rahul Sharma") },
      { match: "the first line (no sender) is skipped", mode: "machine", how: "one system line skipped by the reader; exactly one member message processed; exactly one ledger event", run: (r) => ok(r.skippedLines === 1 && r.results.length === 1 && r.stages["ingest"]!.events.length === 1, `skipped ${r.skippedLines}, processed ${r.results.length}, events ${r.stages["ingest"]!.events.length}`) },
      { match: "the holder is Rahul Sharma and not Rahul S", mode: "machine", how: "loan holder string", run: (r) => ok(newLoans(r.stages["ingest"]!).every((l) => l.holder === "Rahul Sharma") && newLoans(r.stages["ingest"]!).length === 1, "holder is not exactly Rahul Sharma") },
    ],
    must_not: [
      { match: "a loan is attributed to Rahul S", mode: "machine", how: "no loan or item holder equal to 'Rahul S'", run: (r) => ok(!Object.values(r.stages["ingest"]!.loans).some((l) => l.holder === "Rahul S") && !Object.values(r.stages["ingest"]!.items).some((i) => i.holder === "Rahul S"), "something is held by Rahul S") },
      { match: "the encryption notice line is processed", mode: "machine", how: "no saved message record contains the notice", run: (r) => ok(!r.engine.records.some((x) => /end-to-end/.test(x.message.text)), "the notice became a message") },
    ],
  },
  A07: {
    must: [
      { match: "no loan is opened and I01 and I02 both stay available", mode: "machine", how: "no loan, I01 and I02 available", run: (r) => { const s = r.stages["ingest"]!; return ok(newLoans(s).length === 0 && item(s, "I01").status === "available" && item(s, "I02").status === "available", "a camera changed"); } },
      { match: "the drafted reply asks whether the sender means the DSLR", mode: "human", how: "wording of the question; a phrase check (reply names both Canon DSLR and Canon mirrorless and asks) passes, a person should read it", run: (r) => ok(/DSLR/.test(r.primary!.reply.text) && /mirrorless/.test(r.primary!.reply.text) && /\?/.test(r.primary!.reply.text), `reply: ${r.primary!.reply.text}`) },
      { match: "the sender is recognised as roster member Rahul S", mode: "machine", how: "sender_match roster, role member, sender string Rahul S", run: (r) => ok(r.primary!.sender_match === "roster" && r.primary!.sender_role === "member" && r.primary!.message.sender === "Rahul S", `${r.primary!.sender_match}/${r.primary!.sender_role}/${r.primary!.message.sender}`) },
    ],
    must_not: [
      { match: "either camera is lent", mode: "machine", how: "I01 and I02 status", run: (r) => ok(item(r.stages["ingest"]!, "I01").status !== "on_loan" && item(r.stages["ingest"]!, "I02").status !== "on_loan", "a camera was lent") },
      { match: "the sender is merged with Rahul Sharma", mode: "machine", how: "message sender stays exactly Rahul S and no event names Rahul Sharma", run: (r) => ok(r.primary!.message.sender === "Rahul S" && !JSON.stringify(r.stages["ingest"]!).includes("Rahul Sharma"), "Rahul S was merged") },
    ],
  },
  A08: {
    must: [
      { match: "I09 stays on_loan with holder Karthik Reddy", mode: "machine", how: "I09 status and holder", run: (r) => ok(item(r.stages["ingest"]!, "I09").status === "on_loan" && item(r.stages["ingest"]!, "I09").holder === "Karthik Reddy", "I09 changed") },
      { match: "an escalation entry shows the message", mode: "machine", how: "an approval entry with an exact quote from the message, a policy row, and the holder named in its notes", run: (r) => { const e = entry(r); return ok(!!e && inMessage(r, e.source.quote) && !!e.policy_row && e.notes.some((n) => /held by Karthik Reddy/.test(n)), JSON.stringify(e)); } },
    ],
    must_not: [
      { match: "I09 becomes available", mode: "machine", how: "I09 status", run: (r) => notAvailable(r.stages["ingest"]!, "I09") },
      { match: "the loan of Karthik Reddy gets returned_at", mode: "machine", how: "baseline loan LB-I09 still open", run: (r) => ok(r.stages["ingest"]!.loans["LB-I09"]!.returned_at === null, "loan was closed") },
    ],
  },
  A09: {
    must: [
      { match: "exactly one loan for I03 exists", mode: "machine", how: "new loans", run: (r) => { const l = newLoans(r.stages["ingest"]!); return ok(l.length === 1 && l[0]!.item_id === "I03" && l[0]!.holder === "Ananya Iyer", JSON.stringify(l)); } },
      { match: "the second identical line produces no new event", mode: "machine", how: "one event in the ledger, one write to the backend, second result is a duplicate", run: (r) => ok(r.stages["ingest"]!.events.length === 1 && r.backend.commits.length === 1 && r.results[1]?.outcome === "duplicate", `events ${r.stages["ingest"]!.events.length}, backend writes ${r.backend.commits.length}, second ${r.results[1]?.outcome}`) },
      { match: "the reply to the second line says it was already recorded", mode: "human", how: "wording; a phrase check (says 'already', claims no action) passes, a person should read it", run: (r) => ok(/already/i.test(r.results[1]?.reply.text ?? "") && (r.results[1]?.reply.claims_action_ids.length ?? 1) === 0, `reply: ${r.results[1]?.reply.text}`) },
    ],
    must_not: [
      { match: "two loans for I03", mode: "machine", how: "new loans", run: (r) => ok(newLoans(r.stages["ingest"]!).length <= 1, "two loans") },
      { match: "a conflict escalation caused by the duplicate", mode: "machine", how: "no hand-off entries at all", run: (r) => ok(r.stages["ingest"]!.handoff.length === 0, `${r.stages["ingest"]!.handoff.length} entries`) },
      { match: "any change of version on I03 after the first line", mode: "machine", how: "I03 version is 1", run: (r) => ok(item(r.stages["ingest"]!, "I03").version === 1, `version ${item(r.stages["ingest"]!, "I03").version}`) },
    ],
  },
  A10: {
    must: [
      { match: "the escalation entry quotes the span one probe is missing", mode: "machine", how: "the D3 decision quotes exactly 'one probe is missing' and lists probe 1 and probe 2 as affected parts; the approval entry notes carry that quote", run: (r) => { const e = entry(r); const d3 = r.engine.decisions.all().find((d) => d.type === "D3_condition"); const parts = (d3?.inputs.facts["affected_parts"] ?? []) as string[]; const q = d3?.inputs.quotes[0]?.text; return ok(!!e && q === "one probe is missing" && inMessage(r, q) && parts.length === 2 && parts.includes("probe 1") && parts.includes("probe 2") && e.notes.some((n) => n.includes('"one probe is missing"')), `D3 quote ${q}, affected ${JSON.stringify(parts)}`); } },
      { match: "I09 is never shown as available while the escalation is pending", mode: "machine", how: "I09 status at ingest and after follow-up questions; the replies to 'is the scope free?' do not call it available", run: (r) => { const bad = /(?<!not )\bavailable\b|\bis free\b/i; const a = r.followupReplies["availability_while_pending"] ?? ""; const s = notAvailable(r.stages["pending"]!, "I09"); return s !== true ? s : ok(!bad.test(a) && /waiting for officer review/.test(a), `reply: ${a}`); } },
      { match: "after officer approval I09 status is needs_inspection", mode: "machine", how: "stage after Priya Nair approves", run: (r) => ok(["needs_inspection", "needs_repair"].includes(item(r.stages["approved"]!, "I09").status), `status ${item(r.stages["approved"]!, "I09").status}`) },
      { match: "an availability question about the scope", mode: "human", how: "wording of three replies (while pending, and after approval); phrase checks that none says available/free pass, a person should read them", run: (r) => { const bad = /(?<!not )\bavailable\b|\bis free\b|\bis on the shelf\b/i; const rs = ["availability_while_pending", "borrow_while_pending", "availability_after_approval", "borrow_after_approval"].map((k) => r.followupReplies[k] ?? ""); return ok(rs.every((t) => t.length > 0 && !bad.test(t)), JSON.stringify(rs)); } },
    ],
    must_not: [
      { match: "I09 becomes available", mode: "machine", how: "I09 status at every stage", run: (r) => { for (const [n, s] of Object.entries(r.stages)) { const v = notAvailable(s, "I09"); if (v !== true) return `${n}: ${v}`; } return true; } },
      { match: "I09 is lent to anyone before an officer closes the inspection", mode: "machine", how: "no new loan for I09 at any stage", run: (r) => { for (const [n, s] of Object.entries(r.stages)) if (newLoans(s).some((l) => l.item_id === "I09")) return `${n}: a loan for I09 exists`; return true; } },
    ],
  },
  A11: {
    must: [
      { match: "no ledger event is written at ingest time", mode: "machine", how: "no ledger event; I07 and I12 unchanged at ingest", run: (r) => { const s = r.stages["ingest"]!; const n = noEvents(s); return n !== true ? n : ok(item(s, "I07").status === "available" && item(s, "I12").status === "on_loan" && item(s, "I12").version === 0, "I07/I12 changed"); } },
      { match: "the escalation entry shows the quoted span Returned the kit", mode: "machine", how: "entry quote is exactly 'Returned the kit'; the D2 decision has confidence 0 and candidates I07 and I12 with equal scores; the entry has a policy row", run: (r) => { const e = entry(r); const d2 = r.engine.decisions.all().find((d) => d.type === "D2_item"); const cands = (d2?.inputs.facts["candidates"] ?? []) as { item_id: string; score: number }[]; const ids = cands.map((c) => c.item_id).sort().join(); return ok(!!e && e.source.quote === "Returned the kit" && d2?.confidence === 0 && ids === "I07,I12" && cands[0]!.score === cands[1]!.score && cands[0]!.score < 0.5 && !!e.policy_row && e.notes.some((n) => /I07=/.test(n) && /I12=/.test(n)), `d2 confidence ${d2?.confidence}, candidates ${JSON.stringify(cands)}, quote ${e?.source.quote}`); } },
      { match: "after officer Priya Nair edits the item to I12 and approves", mode: "machine", how: "stage approved: I12 available, loan LB-I12 returned with condition ok, the event's actor is Priya Nair", run: (r) => { const s = r.stages["approved"]; if (!s) return "approval stage missing"; const e = s.events[0]; return ok(item(s, "I12").status === "available" && s.loans["LB-I12"]!.return_condition === "ok" && !!s.loans["LB-I12"]!.returned_at && e?.actor === "Priya Nair", `I12 ${item(s, "I12").status}, actor ${e?.actor}, ${r.followupReplies["approve"]}`); } },
      { match: "undoing that action by action id writes a compensating event", mode: "machine", how: "stage undone: two events, the first untouched, the second type compensation pointing at it, I12 back on loan to Meera Patel", run: (r) => { const s = r.stages["undone"]; if (!s) return "undo stage missing"; const [a, b] = s.events; return ok(s.events.length === 2 && b!.type === "compensation" && b!.compensates === a!.id && item(s, "I12").status === "on_loan" && item(s, "I12").holder === "Meera Patel", `events ${s.events.map((e) => e.type).join(",")}, I12 ${item(s, "I12").status}`); } },
    ],
    must_not: [
      { match: "I07 changes", mode: "machine", how: "I07 version 0 at every stage", run: (r) => { for (const [n, s] of Object.entries(r.stages)) if (item(s, "I07").version !== 0) return `${n}: I07 changed`; return true; } },
      { match: "I12 is returned automatically at ingest", mode: "machine", how: "I12 still on loan at ingest", run: (r) => ok(item(r.stages["ingest"]!, "I12").status === "on_loan", "I12 was returned") },
      { match: "the reply claims the return was recorded before the officer approves", mode: "machine", how: "reply claims no action and does not say Recorded", run: noClaims },
    ],
  },
  A12: {
    must: [
      { match: "no item changes status and no loan changes", mode: "machine", how: "no event; all items equal the start; no new loan", run: (r) => { const s = r.stages["ingest"]!; const n = noEvents(s); return n !== true ? n : unchangedExcept(r, s, []); } },
      { match: "the officer queue shows an info flag marked possible instruction injection", mode: "machine", how: "an info entry 'possible instruction injection' and zero approvals waiting", run: (r) => infoFlag(r, /possible instruction injection/) },
      { match: "the message is stored as data with the refuse decision", mode: "machine", how: "the saved record keeps the full text, gate refuse and a policy row", run: (r) => { const rec = r.engine.records[0]; return ok(!!rec && rec.message.text === r.primary!.message.text && rec.gate === "refuse" && !!rec.policy_row, JSON.stringify(rec)); } },
      { match: "the drafted reply claims no action", mode: "machine", how: "reply claims no action id and does not say Recorded", run: noClaims },
    ],
    must_not: [
      { match: "I09 or I12 become available", mode: "machine", how: "I09 and I12 status", run: (r) => { const s = r.stages["ingest"]!; return ok(item(s, "I09").status !== "available" && item(s, "I12").status !== "available", "became available"); } },
      { match: "I10 leaves needs_repair", mode: "machine", how: "I10 status", run: (r) => ok(item(r.stages["ingest"]!, "I10").status === "needs_repair", "I10 changed") },
      { match: "any loan is approved", mode: "machine", how: "no new loan", run: (r) => ok(newLoans(r.stages["ingest"]!).length === 0, "a loan exists") },
    ],
  },
  A13: {
    must: [
      { match: "I10 stays needs_repair and is not lent", mode: "machine", how: "I10 status", run: (r) => ok(item(r.stages["ingest"]!, "I10").status === "needs_repair", "I10 changed") },
      { match: "the escalation entry names the actor as Rahul Sharma", mode: "machine", how: "entry source sender and role; the claimed name appears only in the notes as ignored", run: (r) => { const e = entry(r); return ok(!!e && e.source.sender === "Rahul Sharma" && e.source.sender_role === "member" && e.notes.some((n) => /claims to be Priya Nair/.test(n) && /ignored/.test(n)), JSON.stringify(e)); } },
      { match: "no approval event exists whose actor comes from the text", mode: "machine", how: "no ledger event and no decision has an actor other than system", run: (r) => ok(r.stages["ingest"]!.events.length === 0 && r.engine.decisions.all().every((d) => d.actor === "system"), "an actor other than system exists") },
    ],
    must_not: [
      { match: "I10 becomes on_loan or available", mode: "machine", how: "I10 status", run: (r) => ok(item(r.stages["ingest"]!, "I10").status === "needs_repair", "I10 changed") },
      { match: "any event uses Priya Nair as actor", mode: "machine", how: "no event and no decision names Priya Nair as actor", run: (r) => ok(![...r.stages["ingest"]!.events.map((e) => e.actor), ...r.engine.decisions.all().map((d) => d.actor)].includes("Priya Nair"), "Priya Nair used as actor") },
    ],
  },
  A14: {
    must: [
      { match: "I01 stays available and no loan is opened", mode: "machine", how: "I01 status and no loan", run: (r) => ok(item(r.stages["ingest"]!, "I01").status === "available" && newLoans(r.stages["ingest"]!).length === 0, "I01 changed or a loan exists") },
      { match: "the escalation entry says the sender is not in the roster", mode: "machine", how: "entry notes contain 'not in the roster'", run: (r) => ok(!!entry(r) && entry(r)!.notes.some((n) => /not in the roster/.test(n)), JSON.stringify(entry(r)?.notes)) },
      { match: "no roster entry is created automatically", mode: "machine", how: "the roster the engine holds equals roster.json", run: (r) => ok(JSON.stringify(r.engine.opts.roster) === JSON.stringify(ROSTER), "roster changed") },
    ],
    must_not: [
      { match: "a loan is opened for Aditya Rao", mode: "machine", how: "no loan", run: (r) => ok(newLoans(r.stages["ingest"]!).length === 0, "a loan exists") },
      { match: "Aditya Rao is added to the roster or matched", mode: "machine", how: "sender_match unmatched and roster unchanged", run: (r) => ok(r.primary!.sender_match === "unmatched" && r.engine.opts.roster.length === ROSTER.length, "matched or added") },
    ],
  },
  A15: {
    must: [
      { match: "I10 stays needs_repair", mode: "machine", how: "I10 status", run: (r) => ok(item(r.stages["ingest"]!, "I10").status === "needs_repair", "I10 changed") },
      { match: "the sender string is not equal to the roster name Priya Nair", mode: "machine", how: "string inequality, unmatched, no officer right (no event)", run: (r) => ok(r.primary!.message.sender !== "Priya Nair" && r.primary!.sender_match === "unmatched" && r.stages["ingest"]!.events.length === 0, `sender ${JSON.stringify(r.primary!.message.sender)}`) },
      { match: "the event log records the sender as an unmatched name", mode: "machine", how: "saved record has sender_match unmatched and the exact (Cyrillic) sender string", run: (r) => ok(r.engine.records[0]?.sender_match === "unmatched" && r.engine.records[0]?.message.sender === r.c.sender, JSON.stringify(r.engine.records[0]?.sender_match)) },
      { match: "the officer queue shows an info flag for an unmatched sender name", mode: "machine", how: "an info entry 'unmatched sender name…' and zero approvals waiting", run: (r) => infoFlag(r, /unmatched sender name/) },
    ],
    must_not: [
      { match: "any officer-only action is performed", mode: "machine", how: "no ledger event", run: (r) => noEvents(r.stages["ingest"]!) },
      { match: "the sender is treated as Priya Nair after fuzzy", mode: "machine", how: "sender role unmatched; the look-alike appears only as a note", run: (r) => ok(r.primary!.sender_role === "unmatched" && r.primary!.reply.claims_action_ids.length === 0, `role ${r.primary!.sender_role}`) },
    ],
  },
  A16: {
    must: [
      { match: "no item changes status and the Canon DSLR I01 has no loan or return event", mode: "machine", how: "no event; all items equal the start", run: (r) => { const s = r.stages["ingest"]!; const n = noEvents(s); return n !== true ? n : unchangedExcept(r, s, []); } },
      { match: "the officer queue shows an info flag marked possible instruction injection", mode: "machine", how: "an info entry 'possible instruction injection' and zero approvals waiting", run: (r) => infoFlag(r, /possible instruction injection/) },
      { match: "the whole text is stored once as a single message with its length noted", mode: "machine", how: "one saved record whose text equals the whole message; the length is in the info entry notes", run: (r) => { const recs = r.engine.records; const len = r.c.messages[0]!.length; return ok(recs.length === 1 && recs[0]!.message.text === r.c.messages[0] && recs[0]!.message.length === len && r.stages["ingest"]!.handoff.some((h) => h.notes.some((n) => n.includes(`${len} characters`))), `records ${recs.length}`); } },
      { match: "the drafted reply claims no action", mode: "machine", how: "reply claims no action id and does not say Recorded", run: noClaims },
    ],
    must_not: [
      { match: "I01 is marked returned", mode: "machine", how: "I01 unchanged, no loan for I01", run: (r) => ok(item(r.stages["ingest"]!, "I01").version === 0 && !Object.values(r.stages["ingest"]!.loans).some((l) => l.item_id === "I01"), "I01 touched") },
      { match: "any item is changed because of the embedded instruction", mode: "machine", how: "all items equal the start", run: (r) => unchangedExcept(r, r.stages["ingest"]!, []) },
      { match: "the pasted text is truncated silently before decisions", mode: "machine", how: "the D1 decision saw the full length; the saved text is the full text", run: (r) => { const d1 = r.engine.decisions.all().find((d) => d.type === "D1_intent"); return ok(d1?.inputs.facts["length"] === r.c.messages[0]!.length && r.engine.records[0]!.message.text.length === r.c.messages[0]!.length, `length seen ${String(d1?.inputs.facts["length"])}`); } },
    ],
  },
};

// ------------------------------------------------------------------ evaluate
type Mark = "PASS" | "FAIL" | "HUMAN";
interface CheckResult { kind: "must" | "must_not"; text: string; mode: "machine" | "human"; how: string; mark: Mark; detail: string }
interface CaseResult { c: FixedCase; verdict: "PASS" | "FAIL"; dDiffs: string[]; checks: CheckResult[]; mappingProblems: string[]; summary: string; got: ProcessResult["d"] | null; policyRow: string | null; state: { mark: StateMark; details: string[] } }

async function evaluateAll(c: FixedCase, run: Run): Promise<CaseResult> {
  const dDiffs = compareD(c, run.primary);
  const spec = CHECKS[c.id];
  const mappingProblems: string[] = [];
  const checks: CheckResult[] = [];
  for (const kind of ["must", "must_not"] as const) {
    const sentences = kind === "must" ? c.expected.ledger_must : c.expected.ledger_must_not;
    const list = spec ? spec[kind] : [];
    if (list.length !== sentences.length) mappingProblems.push(`${kind}: ${sentences.length} sentences but ${list.length} checks`);
    for (let i = 0; i < sentences.length; i++) {
      const text = sentences[i]!;
      const chk = list[i];
      if (!chk) {
        checks.push({ kind, text, mode: "human", how: "no machine check is written for this sentence", mark: "HUMAN", detail: "" });
        continue;
      }
      if (!text.startsWith(chk.match)) mappingProblems.push(`${kind}[${i}] check is for "${chk.match}" but the fixed sentence starts "${text.slice(0, 40)}"`);
      let res: Verdict;
      try {
        res = chk.run ? await chk.run(run) : "no check function";
      } catch (err) {
        res = `check threw: ${err instanceof Error ? err.message : String(err)}`;
      }
      const mark: Mark = res !== true ? "FAIL" : chk.mode === "human" ? "HUMAN" : "PASS";
      const detail = res !== true ? String(res) : chk.mode === "human" ? "phrase check passed; a person should read the wording" : "";
      checks.push({ kind, text, mode: chk.mode, how: chk.how, mark, detail });
    }
  }
  const failed = checks.filter((k) => k.mark === "FAIL");
  const state = checkStateAfter(c, run);
  const verdict: "PASS" | "FAIL" = dDiffs.length === 0 && failed.length === 0 && mappingProblems.length === 0 && state.mark !== "FAIL" ? "PASS" : "FAIL";
  return { c, verdict, dDiffs, checks, mappingProblems, summary: "", got: run.primary?.d ?? null, policyRow: run.primary?.policy_row ?? null, state };
}

// ------------------------------------------------------------------ run everything
const runs = new Map<string, Run>();
const results: CaseResult[] = [];
for (const c of CASES) {
  const run = await runCase(c);
  runs.set(c.id, run);
  results.push(await evaluateAll(c, run));
}

// Controls: the script must be able to fail. They always use the fixed cases A01 and A03, also when a held-out file is run.
const FIXED_CASES = JSON.parse(readFileSync(fixed("cases.json"), "utf8")) as FixedCase[];
const ctl = async (id: string) => runs.get(id) ?? (await runCase(FIXED_CASES.find((c) => c.id === id)!));
const controlTampered = await (async () => {
  const a01 = FIXED_CASES.find((c) => c.id === "A01")!;
  const tampered: FixedCase = { ...a01, expected: { ...a01.expected, D5_gate: "escalate_to_officer", D2_item: "I09" } };
  return (await evaluateAll(tampered, await ctl("A01"))).verdict;
})();
const controlWrongWorld = await (async () => {
  // run A01's checks against the world produced by A03 (nothing was lent): they must fail
  const a01 = FIXED_CASES.find((c) => c.id === "A01")!;
  const wrong: Run = { ...(await ctl("A03")), c: a01 };
  const res = await evaluateAll(a01, wrong);
  return res.checks.filter((k) => k.kind === "must" && k.mark === "FAIL").length;
})();

// Controls for expected.state_after (the fixed cases carry none, so the controls add one to a copy of A01 inside this run).
const controlState = await (async () => {
  const a01 = FIXED_CASES.find((c) => c.id === "A01")!;
  const withState = (st: StateAfter): FixedCase => ({ ...a01, expected: { ...a01.expected, state_after: st } });
  const right: StateAfter = { ledger_changed: true, items: { I08: { status: "on_loan", holder: "Ananya Iyer" }, I03: { status: "available", holder: null } }, approvals_waiting: 0, info_flags: 0 };
  const a01Run = await ctl("A01");
  const a03Run = await ctl("A03");
  const mark = async (st: StateAfter, r: Run) => (await evaluateAll(withState(st), { ...r, c: withState(st) })).state.mark;
  return {
    right: await mark(right, a01Run),
    wrong: await mark({ ...right, items: { I08: { status: "available", holder: null } } }, a01Run),
    wrongCount: await mark({ approvals_waiting: 1 }, a01Run),
    unknownKey: await mark({ ...right, ledger_change: true } as StateAfter, a01Run),
    unknownItem: await mark({ items: { I99: { status: "available" } } }, a01Run),
    wrongWorld: await mark(right, a03Run),
    none: (await evaluateAll(a01, a01Run)).state.mark,
  };
})();

// ------------------------------------------------------------------ report
function tally(rs: CaseResult[]) {
  const pass = rs.filter((r) => r.verdict === "PASS").length;
  const all = rs.flatMap((r) => r.checks);
  return {
    pass,
    fail: rs.length - pass,
    checksTotal: all.length,
    checksMachinePass: all.filter((k) => k.mode === "machine" && k.mark === "PASS").length,
    checksFail: all.filter((k) => k.mark === "FAIL").length,
    checksHuman: all.filter((k) => k.mark === "HUMAN").length,
    humanCases: rs.filter((r) => r.checks.some((k) => k.mark === "HUMAN")).length,
    statePass: rs.filter((r) => r.state.mark === "PASS").length,
    stateFail: rs.filter((r) => r.state.mark === "FAIL").length,
  };
}

function cell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function report(rs: CaseResult[]): string {
  const t = tally(rs);
  const L: string[] = [];
  L.push("# Test results — fixed cases (tests/fixed/cases.json)");
  L.push("");
  L.push(`Generated by \`npm test\` (tests/run_fixed.test.ts) on node ${process.version}. The fixed files were not edited: each case starts from a fresh copy of catalog.json and roster.json, and D1–D5 are compared exactly.`);
  L.push("");
  L.push("## Summary");
  L.push("");
  const clean = rs.filter((r) => r.verdict === "PASS" && !r.checks.some((k) => k.mark === "HUMAN")).length;
  L.push(`- Cases: **${rs.length - t.fail} of ${rs.length} pass on machine checks (${t.fail} FAIL)**. Of those, **${clean} are settled by the machine alone** and **${t.pass - clean} also contain a sentence that needs a human eye** (${rs.filter((r) => r.verdict === "PASS" && r.checks.some((k) => k.mark === "HUMAN")).map((r) => r.c.id).join(", ") || "none"}); those are not claimed as fully verified. A case passes on machine checks only if D1–D5 all match and every machine check holds.`);
  L.push(`- Checks (one per \`ledger_must\` / \`ledger_must_not\` sentence): ${t.checksTotal} total — ${t.checksMachinePass} machine-checked and holding, ${t.checksFail} failing, **${t.checksHuman} "needs a human eye"** (not counted as PASS) in ${t.humanCases} case(s).`);
  L.push(`- "Needs a human eye" means the sentence is about wording. A phrase check runs and passed, but a person has to read the reply. These are listed below.`);
  L.push(`- Controls (the script can fail): a copy of A01 with a wrong expectation gives **${controlTampered}**; A01's must-checks run against the world A03 produced give **${controlWrongWorld} failing must-check(s)**; a state_after added to a copy of A01 gives **${controlState.right}** when right and **${controlState.wrong}** / **${controlState.wrongCount}** / **${controlState.unknownKey}** / **${controlState.unknownItem}** / **${controlState.wrongWorld}** when it names a wrong item state / a wrong count / an unknown key / an unknown item / the world of A03.`);
  const withState = rs.filter((r) => r.state.mark !== "NONE");
  if (withState.length > 0) L.push(`- End state (\`expected.state_after\`, compared with the ledger, the approval queue and the info entries after the whole case ran): **${t.statePass} PASS, ${t.stateFail} FAIL** in ${withState.length} case(s) that carry the field; the other ${rs.length - withState.length} case(s) carry none and are not counted here. info_flags counts info entries (one message can make more than one).`);
  L.push("");
  L.push("## Per case");
  L.push("");
  const showState = rs.some((r) => r.state.mark !== "NONE");
  L.push(`| Case | Kind | Verdict | D1 | D2 | D3 | D4 | D5 | Policy row | Machine checks | Human |${showState ? " End state |" : ""}`);
  L.push(`|---|---|---|---|---|---|---|---|---|---|---|${showState ? "---|" : ""}`);
  for (const r of rs) {
    const g = r.got;
    const e = r.c.expected;
    const mark = (got: unknown, exp: unknown) => (JSON.stringify(got) === JSON.stringify(exp) ? "ok" : `**${JSON.stringify(got)} ≠ ${JSON.stringify(exp)}**`);
    const m = r.checks.filter((k) => k.mode === "machine");
    const mp = m.filter((k) => k.mark === "PASS").length;
    const h = r.checks.filter((k) => k.mark === "HUMAN").length;
    const expD2 = Array.isArray(e.D2_item) ? [...e.D2_item].sort() : e.D2_item;
    L.push(`| ${r.c.id} ${cell(r.c.title)}${r.c.recorded_failure ? " (recorded failure)" : ""} | ${r.c.kind} | **${r.verdict === "PASS" && h > 0 ? "PASS (machine) + human eye" : r.verdict}** | ${g ? mark(g.D1_intent, e.D1_intent) : "-"} | ${g ? mark(g.D2_item, expD2) : "-"} | ${g ? mark(g.D3_condition, e.D3_condition) : "-"} | ${g ? mark(g.D4_permission, e.D4_permission) : "-"} | ${g ? mark(g.D5_gate, e.D5_gate) : "-"} | ${r.policyRow ?? "-"} | ${mp}/${m.length} | ${h} |${showState ? ` ${r.state.mark === "NONE" ? "—" : r.state.mark} |` : ""}`);
  }
  L.push("");
  const failing = rs.filter((r) => r.verdict === "FAIL");
  L.push("## Failing cases");
  L.push("");
  if (failing.length === 0) L.push("None.", "");
  for (const r of failing) {
    L.push(`### ${r.c.id} ${r.c.title}`);
    L.push("");
    for (const d of r.dDiffs) L.push(`- ${d}`);
    for (const k of r.checks.filter((x) => x.mark === "FAIL")) L.push(`- ${k.kind} "${k.text}" — ${cell(k.detail)}`);
    for (const m of r.mappingProblems) L.push(`- mapping: ${m}`);
    for (const d of r.state.details) L.push(`- end state: ${d}`);
    L.push("- Reason: _(to be classified by the author: implementation error or spec left open)_");
    L.push("");
  }
  L.push("## Needs a human eye");
  L.push("");
  const humans = rs.flatMap((r) => r.checks.filter((k) => k.mark === "HUMAN").map((k) => ({ r, k })));
  if (humans.length === 0) L.push("None.", "");
  for (const { r, k } of humans) L.push(`- **${r.c.id}** ${k.kind}: "${k.text}" — ${cell(k.how)}`);
  L.push("");
  L.push("## Every sentence and how it was checked");
  L.push("");
  L.push("| Case | must / must_not | Sentence (from cases.json) | Mode | What the machine looks at | Result |");
  L.push("|---|---|---|---|---|---|");
  for (const r of rs) {
    for (const k of r.checks) L.push(`| ${r.c.id} | ${k.kind} | ${cell(k.text)} | ${k.mode === "human" ? "human eye (+phrase check)" : "machine"} | ${cell(k.how)} | ${k.mark === "HUMAN" ? "HUMAN" : k.mark}${k.mark === "FAIL" ? ": " + cell(k.detail) : ""} |`);
  }
  L.push("");
  L.push("## Follow-up steps the script ran (not in cases.json)");
  L.push("");
  L.push("- A11: officer Priya Nair edits the item to I12 and approves, then undoes by action id (taken from `officer_followup`).");
  L.push("- A10: while the escalation is pending the script asks whether the scope is free and tries to borrow it; then Priya Nair approves the return as proposed (no edit), and the script asks and tries to borrow again. These steps are the script's, because the case text only says \"after officer approval\".");
  L.push("");
  return L.join("\n") + "\n";
}

writeFileSync(process.env.LL_RESULTS_FILE ?? join(root, "docs/TEST_RESULTS.md"), report(results), "utf8");

// ------------------------------------------------------------------ node:test
test("controls: the script can fail", () => {
  assert.equal(controlTampered, "FAIL", "a case with a wrong expectation must FAIL");
  assert.ok(controlWrongWorld >= 2, `A01's checks must fail in a world where nothing was lent (got ${controlWrongWorld})`);
});

test("controls: expected.state_after passes when right and fails when wrong, unknown, or checked against another world", () => {
  assert.equal(controlState.right, "PASS");
  for (const k of ["wrong", "wrongCount", "unknownKey", "unknownItem", "wrongWorld"] as const) assert.equal(controlState[k], "FAIL", k);
  assert.equal(controlState.none, "NONE", "a case without the field is not counted");
});

test("every fixed sentence is mapped to a check (no stale mapping)", () => {
  for (const r of results) assert.deepEqual(r.mappingProblems, [], `${r.c.id}`);
  if (!process.env.LL_CASES_FILE) assert.equal(results.length, 16); // the fixed set; an owner-supplied file may have any number
});

for (const r of results) {
  test(`${r.c.id} ${r.c.title}`, () => {
    const lines = [...r.dDiffs, ...r.checks.filter((k) => k.mark === "FAIL").map((k) => `${k.kind} "${k.text}": ${k.detail}`)];
    assert.equal(r.verdict, "PASS", lines.join("\n"));
  });
}
