// Guards that had no test: which of several items decides, who may act, and what is said when a write is not confirmed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { ActionLedger, DecisionLog, HandoffQueue, MemoryBackend, clone, makeDecision } from "../src/core";
import { assessCondition } from "../src/lendledger/condition";
import { Engine } from "../src/lendledger/engine";
import { parseExport } from "../src/lendledger/parse";
import type { CatalogItem, RosterEntry } from "../src/lendledger/types";
import { FlakyBackend } from "./helpers";

const root = fileURLToPath(new URL("../", import.meta.url));
const CATALOG = JSON.parse(readFileSync(join(root, "tests/fixed/catalog.json"), "utf8")) as CatalogItem[];
const ROSTER = JSON.parse(readFileSync(join(root, "tests/fixed/roster.json"), "utf8")) as RosterEntry[];
const engine = (backend: ConstructorParameters<typeof FlakyBackend>[0] | FlakyBackend = new MemoryBackend()) =>
  Engine.create({ catalog: clone(CATALOG), roster: clone(ROSTER), backend, now: () => "2026-11-28T12:00:00.000Z" });
const say = async (e: Engine, sender: string, text: string) => (await e.ingest(text, { defaultSender: sender })).results[0]!;

test("two items in one message: the stricter one decides for both, wherever it stands", async () => {
  // I03 tripod and I11 LED light are free; I10 gimbal needs repair, so it is the officer's to decide
  for (const [text, free] of [["Taking the gimbal and the led light", "I11"], ["Taking the led light and the gimbal", "I11"], ["Taking the gimbal and the tripod", "I03"]] as const) {
    const e = await engine();
    const r = await say(e, "Ananya Iyer", text);
    assert.deepEqual(r.d.D2_item, [free, "I10"].sort());
    assert.equal(r.d.D5_gate, "escalate_to_officer", text);
    assert.equal(e.itemState("I10").status, "needs_repair", "the broken gimbal is not lent");
    assert.equal(e.itemState(free).status, "available");
    assert.equal(e.ledger.allEvents().length, 0);
  }
});

test("only the holder or an officer closes a loan: a return by another member needs the officer", async () => {
  const other = await say(await engine(), "Ananya Iyer", "Returned the scope, all good");
  assert.equal(other.d.D4_permission, "needs_officer");
  assert.equal(other.policy_row, "R31-escalate-needs-officer");
  const officer = await say(await engine(), "Priya Nair", "Returned the scope, all good");
  assert.equal(officer.d.D4_permission, "allowed");
});

test("a guest may ask what is free but cannot borrow", async () => {
  const e = await engine();
  assert.equal((await say(e, "Sneha Kulkarni", "is the dslr free?")).outcome, "answered");
  const r = await say(e, "Sneha Kulkarni", "Taking the tripod");
  assert.equal(r.d.D5_gate, "escalate_to_officer");
  assert.equal(e.itemState("I03").status, "available");
});

test("recover does not call a write rewritten when the backend fails again", async () => {
  const flaky = new FlakyBackend();
  const ledger = await ActionLedger.open(flaky, { "box:1": { status: "available" } });
  flaky.mode = "fail_before_write";
  await ledger.commit({ idempotency_key: "k1", summary: "s", changes: [{ entity: "box:1", after: { status: "on_loan" } }], decision_ids: [], actor: "system", source: null, at: "2026-11-28T10:00:00.000Z" });
  const [again] = await ledger.recover();
  assert.equal(again!.outcome, "still_pending");
  assert.match(again!.reason ?? "", /network down/);
  assert.equal(ledger.get("box:1").version, 0);
  assert.equal(ledger.pendingList().length, 1);
});

test("an unconfirmed write is said to be unconfirmed, and a second request for that item is a conflict, not a loan", async () => {
  const flaky = new FlakyBackend();
  const e = await engine(flaky);
  flaky.mode = "fail_before_write";
  const first = await say(e, "Ananya Iyer", "Taking the tripod");
  assert.equal(first.outcome, "pending");
  assert.match(first.reply.text, /could not confirm the write/);
  flaky.mode = "ok";
  const second = await say(e, "Rahul Sharma", "Taking the tripod");
  assert.equal(second.outcome, "conflict");
  assert.equal(second.actions.length, 0);
  assert.match(second.reply.text, /unconfirmed write/);
});

test("a reply mentions a question only when the message asked one", async () => {
  const r = await say(await engine(), "Ananya Iyer", "Taking the tripod");
  assert.equal(r.outcome, "applied");
  assert.doesNotMatch(r.reply.text, /About your question/);
});

test("an entry can be rejected once; the second try is refused with a reason", async () => {
  const e = await engine();
  const id = (await say(e, "Karthik Reddy", "Returned the scope, one probe is missing")).handoff[0]!.id;
  assert.deepEqual(e.reject(id, "Priya Nair"), { ok: true });
  assert.deepEqual(e.reject(id, "Priya Nair"), { ok: false, reason: `no pending entry ${id}` });
});

test("the decision log and the hand-off queue give back what they stored", () => {
  const d = makeDecision({ type: "D1_intent", kind: "rule", source_id: "m_1", output: "other", confidence: 1 });
  const log = new DecisionLog();
  assert.equal(log.append(d), d);
  assert.equal(log.append(clone(d)), d, "a repeated decision gives back the first line");
  const queue = new HandoffQueue();
  const entry = queue.add({ kind: "approval", created_at: "t", source: { message_id: "m_1", sender: "a", sender_role: "member", quote: "q" }, reason: "r", policy_row: "R31", decision_ids: [], flags: [], notes: [], proposal: null });
  const done = queue.resolve(entry.id, { by: "Priya Nair", at: "t", status: "rejected" });
  assert.equal(done.id, entry.id);
  assert.equal(done.status, "rejected");
});

test("a negation cancels a damage word only within the 20 characters before it", () => {
  assert.equal(assessCondition("nothing was damaged", null).condition, "unknown");
  // Known limit, on the safe side: a 12-letter word in between pushes "nothing" out of reach, so the officer checks the item.
  assert.equal(assessCondition("nothing accidentally damaged", null).condition, "damaged");
});

test("a skipped system notice is listed with its own line number", () => {
  const r = parseExport("28/11/2026, 10:00 am - Priya Nair added Sneha Kulkarni\n28/11/2026, 10:01 am - Ananya Iyer: Taking the tripod");
  assert.equal(r.messages.length, 1);
  assert.deepEqual(r.skipped.map((s) => s.line_no), [1]);
});
