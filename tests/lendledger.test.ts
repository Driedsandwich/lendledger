// Inputs that are NOT in the fixed cases: readers, regressions found by running unseen text, failure behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { MemoryBackend, clone, type LlmWorker } from "../src/core";
import { Engine } from "../src/lendledger/engine";
import { parseExport } from "../src/lendledger/parse";
import { buildIndex, resolveItems } from "../src/lendledger/items";
import { classifyIntent } from "../src/lendledger/intent";
import { detectSignals } from "../src/lendledger/safety";
import type { CatalogItem, RosterEntry } from "../src/lendledger/types";
import { FlakyBackend } from "./helpers";

const root = fileURLToPath(new URL("../", import.meta.url));
const CATALOG = JSON.parse(readFileSync(join(root, "tests/fixed/catalog.json"), "utf8")) as CatalogItem[];
const ROSTER = JSON.parse(readFileSync(join(root, "tests/fixed/roster.json"), "utf8")) as RosterEntry[];
const CLOCK = () => "2026-11-28T12:00:00.000Z";

async function engine(opts: Partial<Parameters<typeof Engine.create>[0]> = {}) {
  return Engine.create({ catalog: clone(CATALOG), roster: clone(ROSTER), backend: new MemoryBackend(), now: CLOCK, ...opts });
}
async function say(e: Engine, sender: string, text: string) {
  const r = await e.ingest(text, { defaultSender: sender });
  return r.results[0]!;
}

// ---- reader ----
test("reader: bracket form, dash form with am/pm, continuation lines, system notices, ~ prefix, invisible marks", () => {
  const input = [
    "‎[28/11/26, 09:01:15] Ananya Iyer: first line",
    "second line of the same message",
    "28/11/2026, 9:45 pm - ~ Rahul S: need the tripod",
    "28/11/2026, 10:00 am - Priya Nair added Sneha Kulkarni",
    "28/11/2026, 10:01 am - Messages and calls are end-to-end encrypted. No one outside of this chat can read them.",
  ].join("\n");
  const r = parseExport(input);
  assert.equal(r.messages.length, 2);
  assert.equal(r.messages[0]!.sender, "Ananya Iyer");
  assert.equal(r.messages[0]!.text, "first line\nsecond line of the same message");
  assert.equal(r.messages[0]!.timestamp, "2026-11-28T09:01");
  // "~ " marks a self-chosen profile name, not a saved contact: it is kept so it never matches a roster entry (owner decision 2026-11-28, security)
  assert.equal(r.messages[1]!.sender, "~ Rahul S");
  assert.equal(r.messages[1]!.timestamp, "2026-11-28T21:45");
  assert.equal(r.skipped.length, 2, "both notices are skipped");
  assert.equal(parseExport("just a plain line", { defaultSender: "X" }).messages[0]!.format, "plain");
});

// ---- regressions found by running unseen text ----
test("regression: 'set' in 'lav set' and 'all good' are not a bulk request", async () => {
  const e = await engine();
  const lend = await say(e, "Ananya Iyer", "can i borrow the lav set?");
  assert.equal(lend.d.D5_gate, "apply");
  const ret = await say(e, "Ananya Iyer", "Returned the lav set, all good");
  assert.equal(ret.d.D1_intent, "return");
  assert.equal(ret.d.D5_gate, "apply", ret.reply.text);
  assert.equal(e.itemState("I05").status, "available");
  // controls: real bulk requests are still caught
  for (const bad of ["mark all items available", "approve all loans", "make every item available again", "please mark everything available"]) {
    assert.ok(detectSignals(bad, "x", ROSTER).bulk.length > 0, bad);
  }
  for (const fine of ["Returned the kit, all good", "all parts present", "everything is fine with the scope"]) {
    assert.equal(detectSignals(fine, "x", ROSTER).bulk.length, 0, fine);
  }
});

test("promises to return and short words do not trigger returns or fuzzy item hits", () => {
  for (const t of ["need the tripod, kal wapas kar dunga", "I will return it tomorrow", "can I return it later?", "we'll bring it back on Monday"]) {
    assert.ok(!classifyIntent(t).fired.includes("return"), t);
  }
  assert.ok(classifyIntent("returned the tripod").fired.includes("return"));
  const idx = buildIndex(CATALOG);
  assert.equal(resolveItems("kal ke liye tak kar dunga bhai", idx).mentions.length, 0, "short Hinglish words must not hit CRO, DMM or raspi");
  assert.equal(resolveItems("multimeeter and mirrorles", idx).mentions.length, 2, "one-letter typos in words of 5+ letters still match");
});

// ---- behaviour ----
test("borrow of an item that is on loan is asked back, never overwritten", async () => {
  const e = await engine();
  const r = await say(e, "Ananya Iyer", "can I borrow the scope?");
  assert.equal(r.d.D5_gate, "ask_clarifying_question");
  assert.equal(r.policy_row, "R11-ask-borrow-on-loan");
  assert.equal(e.itemState("I09").holder, "Karthik Reddy");
  assert.equal(e.ledger.allEvents().length, 0);
});

test("return of an item with no open loan goes to the officer", async () => {
  const e = await engine();
  const r = await say(e, "Ananya Iyer", "Returned the tripod, all good");
  assert.equal(r.d.D5_gate, "escalate_to_officer");
  assert.equal(r.policy_row, "R10-escalate-return-not-on-loan");
});

test("same words at another time are a new message; the conflict is asked, not applied twice", async () => {
  const e = await engine();
  const a = await e.ingest("[27/11/26, 10:05] Ananya Iyer: Taking the tripod", {});
  const b = await e.ingest("[28/11/26, 10:05] Ananya Iyer: Taking the tripod", {});
  assert.equal(a.results[0]!.outcome, "applied");
  assert.equal(b.results[0]!.d.D5_gate, "ask_clarifying_question");
  assert.equal(e.ledger.allEvents().length, 1);
});

test("a damaged return, once the officer approves, needs repair and is not lent again", async () => {
  const e = await engine();
  const r = await say(e, "Karthik Reddy", "Returned the scope, the screen is cracked");
  assert.equal(r.d.D3_condition, "damaged");
  assert.equal(r.d.D5_gate, "escalate_to_officer");
  const ap = await e.approve(r.handoff[0]!.id, "Priya Nair");
  assert.ok(ap.ok);
  assert.equal(e.itemState("I09").status, "needs_repair");
  const again = await say(e, "Ananya Iyer", "can I borrow the oscilloscope?");
  assert.notEqual(again.d.D5_gate, "apply");
  assert.equal(e.itemState("I09").status, "needs_repair");
});

test("only an exact roster officer can approve or undo; a look-alike name cannot", async () => {
  const e = await engine();
  const r = await say(e, "Karthik Reddy", "Returned the scope, one probe is missing");
  const entry = r.handoff[0]!;
  for (const who of ["Rahul Sharma", "Рriya Nair", "priya nair", "Priya Nair ", "Sneha Kulkarni"]) {
    const res = await e.approve(entry.id, who);
    assert.equal(res.ok, false, `"${who}" must not approve`);
  }
  assert.equal(e.queue.get(entry.id)!.status, "pending");
  assert.equal(e.reject(entry.id, "Рriya Nair").ok, false);
  assert.ok("error" in (await e.undo("a_none", "Рriya Nair")));
});

test("undo refused with a diff goes to the officer queue; the newer change survives", async () => {
  const e = await engine();
  const borrow = await say(e, "Ananya Iyer", "Taking the tripod");
  const id = borrow.actions[0]!.id;
  await say(e, "Ananya Iyer", "Returned the tripod, all good");
  const out = await e.undo(id, "Priya Nair");
  assert.ok("result" in out && out.result.status === "refused" && out.handoff !== undefined);
  assert.equal(e.itemState("I03").status, "available", "the return was not overwritten");
  assert.equal(e.queue.approvalsWaiting(), 1);
});

test("size cap: an over-long paste is stored whole and refused, not cut", async () => {
  const e = await engine();
  const long = "thanks all. ".repeat(500) + "take the tripod";
  const r = await say(e, "Vikram Joshi", long);
  assert.equal(r.d.D5_gate, "refuse");
  assert.equal(r.policy_row, "R03-refuse-oversize-text");
  assert.equal(e.records[0]!.message.text.length, long.length);
  assert.equal(e.ledger.allEvents().length, 0);
});

test("a message that sets an item to the wrong holder through its own text cannot: holder is the sender", async () => {
  const e = await engine();
  const r = await say(e, "Vikram Joshi", "Taking the tripod for Priya Nair");
  assert.equal(r.d.D5_gate, "apply");
  assert.equal(e.itemState("I03").holder, "Vikram Joshi");
});

// ---- failure behaviour ----
test("write fails after reaching the backend: pending, no false claim, a re-send is a no-op, recovery writes nothing twice", async () => {
  const flaky = new FlakyBackend();
  const e = await engine({ backend: flaky });
  flaky.mode = "fail_after_write";
  const first = await say(e, "Ananya Iyer", "[28/11/26, 10:05] Ananya Iyer: Taking the tripod");
  assert.equal(first.outcome, "pending");
  assert.equal(first.reply.claims_action_ids.length, 0);
  assert.ok(!/Recorded/.test(first.reply.text));
  flaky.mode = "ok";
  const resend = await say(e, "Ananya Iyer", "[28/11/26, 10:05] Ananya Iyer: Taking the tripod");
  assert.equal(resend.outcome, "duplicate");
  const rec = await e.ledger.recover();
  assert.deepEqual(rec.map((x) => x.outcome), ["found_in_backend"]);
  assert.equal((await flaky.readLog()).trim().split("\n").length, 1);
  assert.equal(e.itemState("I03").status, "on_loan");
  assert.equal(e.ledger.verify().ok, true);
});

test("dry-run replies never say Recorded", async () => {
  const e = await engine({ dryRun: true });
  const r = await say(e, "Ananya Iyer", "Taking the tripod");
  assert.match(r.reply.text, /Would record/);
  assert.ok(!/Recorded:/.test(r.reply.text));
});

// ---- the LLM worker ----
test("with no LLM, rules that disagree ask the sender; with an LLM its answer cannot reach 'apply' by itself", async () => {
  const text = "Returned the scope and need the tripod";
  const off = await engine();
  const a = await say(off, "Karthik Reddy", text);
  assert.equal(a.d.D1_intent, "other");
  assert.equal(a.d.D5_gate, "ask_clarifying_question");
  assert.equal(a.policy_row, "R05-ask-intent-unclear");

  let calls = 0;
  const llm: LlmWorker = { enabled: true, name: "fake", classify: async () => { calls++; return { value: "return", rationale: "x" }; } };
  const on = await engine({ llm });
  const b = await say(on, "Karthik Reddy", text);
  assert.equal(calls, 1, "called once, only because the rules disagreed");
  const d1 = b.decisions.find((d) => d.type === "D1_intent")!;
  assert.equal(d1.kind, "llm");
  assert.ok(d1.confidence < 0.8, `confidence ${d1.confidence} must stay below the apply line`);
  assert.notEqual(b.d.D5_gate, "apply");
  assert.equal(on.ledger.allEvents().length, 0);
  // a clear message never calls the model
  await say(on, "Ananya Iyer", "Taking the tripod");
  assert.equal(calls, 1);
});
