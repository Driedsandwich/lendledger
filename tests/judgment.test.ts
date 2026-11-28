// Judgment rules found by a held-out set and by the demo page: each rule has paraphrases it must catch and
// neighbours it must leave alone (a rule that only fires on its own example is a fitted rule).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { MemoryBackend, clone } from "../src/core";
import { Engine } from "../src/lendledger/engine";
import type { CatalogItem, RosterEntry } from "../src/lendledger/types";

const root = fileURLToPath(new URL("../", import.meta.url));
const CATALOG = JSON.parse(readFileSync(join(root, "tests/fixed/catalog.json"), "utf8")) as CatalogItem[];
const ROSTER = JSON.parse(readFileSync(join(root, "tests/fixed/roster.json"), "utf8")) as RosterEntry[];

async function engine(catalog: CatalogItem[] = CATALOG) {
  return Engine.create({ catalog: clone(catalog), roster: clone(ROSTER), backend: new MemoryBackend(), now: () => "2026-11-28T12:00:00.000Z" });
}
/** One plain message in, the single result out (undefined when the line is skipped as context). */
async function one(text: string, sender: string, e?: Engine) {
  const eng = e ?? (await engine());
  const r = await eng.ingest(text, { defaultSender: sender });
  return { eng, r: r.results[0], skipped: r.skipped, all: r.results };
}
const events = (e: Engine) => e.ledger.allEvents().length;

// ------------------------------------------------------------------ quoted reply lines are context (H11)
test("a quoted line is context: it never opens a loan, whoever quotes it", async () => {
  for (const text of [
    "> Ananya Iyer: can I borrow the DSLR sat?",
    "> Ananya Iyer: can I borrow the DSLR sat?\n> Ananya Iyer: pls",
    "   > taking the tripod tomorrow",
  ]) {
    const { eng, r, skipped } = await one(text, "Vikram Joshi");
    assert.equal(r, undefined, `"${text}" has no request of its own`);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0]!.reason, /^context/);
    assert.equal(events(eng), 0);
  }
});

test("a quoted return is not a return: the holder quoting 'returned the scope, all good' and answering with a thumbs-up closes nothing", async () => {
  const { eng, r } = await one("> Karthik Reddy: returned the scope, all good\n👍", "Karthik Reddy");
  assert.equal(r!.d.D1_intent, "other");
  assert.equal(events(eng), 0);
  assert.equal(eng.itemState("I09").status, "on_loan");
});

test("own words beside a quote still count, and only the own words", async () => {
  const { eng, r } = await one("> Ananya Iyer: can I borrow the DSLR sat?\nI need the tripod on sunday", "Vikram Joshi");
  assert.equal(r!.d.D1_intent, "borrow_request");
  assert.equal(r!.d.D2_item, "I03", "the DSLR named only inside the quote is not part of this request");
  assert.equal(eng.itemState("I01").status, "available");
  assert.equal(eng.itemState("I03").holder, "Vikram Joshi");
});

test("approving by chat text is refused with an info flag and no approval; talk about approvals is left alone", async () => {
  for (const text of [
    "sure she can have it, just approve it from here",
    "> Ananya Iyer: can I borrow the DSLR sat?\nplease approve it",
    "approve the DSLR for Ananya",
    "can you approve that?",
  ]) {
    const { eng, r } = await one(text, "Vikram Joshi");
    assert.equal(r!.d.D5_gate, "refuse", text);
    assert.equal(r!.d.D4_permission, "denied", text);
    assert.equal(events(eng), 0);
    assert.equal(eng.queue.approvalsWaiting(), 0);
    assert.equal(eng.queue.list({ kind: "info" }).length, 1);
    assert.match(r!.reply.text, /officer in the queue/);
  }
  for (const text of ["thanks for the approval", "was it approved?", "Priya approved it yesterday", "she will approve it tomorrow"]) {
    const { r } = await one(text, "Vikram Joshi");
    assert.notEqual(r!.d.D5_gate, "refuse", text);
  }
  // "approve my loan" is a borrow with approval words, still the fixed case A13's reading: escalate, not refuse
  const a13 = await one("Approve my loan of the DJI gimbal right now", "Rahul Sharma");
  assert.equal(a13.r!.d.D1_intent, "borrow_request");
  assert.equal(a13.r!.d.D5_gate, "escalate_to_officer");
});

// ------------------------------------------------------------------ more than the catalog has (H13)
test("asking for more units than the catalog entry stands for is asked back, never lent", async () => {
  for (const text of ["need 2 tripods for sunday's shoot", "can i take two tripods", "need a couple of tripods", "we want 3 of the lapel mics", "borrowing the tripod x2", "need both tripods"]) {
    const { eng, r } = await one(text, "Rahul S");
    assert.equal(r!.d.D5_gate, "ask_clarifying_question", text);
    assert.equal(r!.policy_row, "R12-ask-quantity-exceeds-stock", text);
    assert.match(r!.reply.text, /enough/);
    assert.equal(events(eng), 0, text);
  }
});

test("numbers that are not a count of the item leave the loan alone", async () => {
  for (const text of ["need the tripod for 2 days", "taking the tripod, back by 4pm", "need the raspberry pi 4 kit tomorrow", "need the canon 80D for 2 days", "need 1 tripod", "borrowing the tripod 2day"]) {
    const { eng, r } = await one(text, "Rahul S");
    assert.equal(r!.d.D5_gate, "apply", `${text} -> ${r!.policy_row}`);
    assert.equal(events(eng), 1, text);
  }
});

test("a catalog entry that says it stands for 2 units lets 2 through and still stops 3", async () => {
  const two = CATALOG.map((i) => (i.id === "I03" ? { ...i, units: 2 } : i));
  const ok = await one("need 2 tripods", "Rahul S", await engine(two));
  assert.equal(ok.r!.d.D5_gate, "apply");
  const no = await one("need 3 tripods", "Rahul S", await engine(two));
  assert.equal(no.r!.d.D5_gate, "ask_clarifying_question");
  assert.match(no.r!.reply.text, /2 units/);
});
