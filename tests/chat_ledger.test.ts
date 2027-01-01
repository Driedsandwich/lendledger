// Follow a message through the shared engine to the loan, the reply and the officer's queue.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Engine } from "../src/lendledger/engine";
import { Session } from "../src/web/session";
import { DEFAULT_WORLD } from "../src/web/world";

const member = "Rahul S";
const holder = "Karthik Reddy";
const officer = "Priya Nair";
const fresh = async (catalog = DEFAULT_WORLD.catalog) => (await Session.create({ ...DEFAULT_WORLD, catalog })).engine;
async function say(e: Engine, text: string, sender = member) {
  return (await e.ingest(text, { defaultSender: sender })).results[0]!;
}

test("phone apostrophes in a fault or missing part override reassuring words and keep the original quote", async () => {
  for (const [words, condition] of [["it doesn’t work", "damaged"], ["it won’t turn on", "damaged"], ["can’t find a probe", "parts_missing"]]) {
    const e = await fresh();
    const r = await say(e, `Returned the scope, all good except ${words}`, holder);
    assert.equal(r.d.D3_condition, condition, words);
    assert.equal(r.outcome, "escalated");
    assert.ok(r.decisions.find((d) => d.type === "D3_condition")!.inputs.quotes[0]!.text.includes(words));
    assert.equal(e.ledger.allEvents().length, 0);
  }
});

test("needing to return an item is not asking for a loan", async () => {
  const e = await fresh();
  const r = await say(e, "I need to return the tripod tomorrow");
  assert.equal(r.outcome, "asked");
  assert.equal(e.itemState("I03").status, "available");
  assert.equal((await say(e, "I need to borrow the tripod, will return it tomorrow")).outcome, "applied");
});

test("an old hand-off cannot close the next borrower's loan", async () => {
  const s = await Session.create();
  const e = s.engine;
  const id = (await say(e, "Returned the scope", holder)).handoff[0]!.id;
  assert.ok(s.preview(id).ok);
  await say(e, "Returned the scope, all good", holder);
  await say(e, "Need the scope");
  assert.equal((await e.approve(id, officer)).ok, false);
  assert.equal(s.preview(id).ok, false);
  // Older saved hand-offs have the original holder in D4 but no loan id.
  const saved = e.queue.get(id)!.proposal as unknown as { units: { loan_id?: string }[] };
  delete saved.units[0]!.loan_id;
  assert.equal((await e.approve(id, officer)).ok, false);
  assert.equal(e.itemState("I09").holder, member);
  assert.equal(e.ledger.allEvents().length, 2);
  assert.ok(e.reject(id, officer).ok);
});

test("a failed second return in one approval leaves the first loan alone too", async () => {
  const e = await fresh();
  const r = await say(e, "Returned the scope and the LED light, all good", holder);
  assert.equal((await e.approve(r.handoff[0]!.id, officer)).ok, false);
  assert.equal(e.ledger.allEvents().length, 0);
  assert.equal(e.itemState("I09").holder, holder);
  assert.equal(e.queue.approvalsWaiting(), 1);
});

test("an approved damage report does not strand the holder's open loan", async () => {
  const s = await Session.create();
  const e = s.engine;
  const damage = await say(e, "The scope is broken", holder);
  assert.ok((await e.approve(damage.handoff[0]!.id, officer)).ok);
  const r = await say(e, "Returned the scope, still broken", holder);
  assert.equal(r.outcome, "escalated");
  const id = r.handoff[0]!.id;
  assert.ok(s.preview(id).ok);
  assert.ok((await e.approve(id, officer)).ok);
  assert.equal(e.itemState("I09").holder, null);
  assert.equal(e.itemState("I09").status, "needs_repair");
  assert.ok(!e.snapshot().open_loans.some((l) => l.item_id === "I09"));
});

test("a card does not say the whole loan was undone after only one of its two actions was undone", async () => {
  const s = await Session.create();
  const [entry] = (await s.send(member, "Need the tripod and DSLR")).entries;
  await s.send(member, "Returned the tripod, all good");
  const undo = await s.undo(entry!.result.actions.map((a) => a.id), officer);
  assert.equal(undo.ok, false);
  assert.match(s.ledgerLine(entry!), /partly undone/i);
  assert.equal(s.approvalsWaiting(), 1);
  assert.equal(s.compensated(entry!.result.actions.map((a) => a.id)).length, 1);
});

test("an approved fault does not release a held item for a second loan", async () => {
  const s = await Session.create();
  const e = s.engine;
  const damage = await say(e, "The scope is broken", holder);
  assert.ok((await e.approve(damage.handoff[0]!.id, officer)).ok);
  const r = await say(e, "Need the scope");
  const id = r.handoff[0]!.id;
  assert.equal((await e.approve(id, officer)).ok, false);
  assert.equal(s.preview(id).ok, false);
  assert.equal(e.itemState("I09").holder, holder);
  assert.equal(e.ledger.allEvents().length, 1);
});

test("the preview assigns the same two distinct loan numbers as approval", async () => {
  const s = await Session.create();
  const r = await say(s.engine, "Need the tripod and the projector", "Sneha Kulkarni");
  const id = r.handoff[0]!.id;
  const preview = s.preview(id);
  assert.ok(preview.ok);
  assert.equal(s.ledgerEvents().length, 0);
  const approved = await s.approve(id, officer);
  assert.ok(approved.ok);
  assert.equal(approved.events.length, 2);
  assert.deepEqual(preview.summary.match(/loan L\d+/g), ["loan L001", "loan L002"]);
  assert.deepEqual(approved.reply.text.match(/loan L\d+/g), preview.summary.match(/loan L\d+/g));
});
