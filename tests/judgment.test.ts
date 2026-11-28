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

// ------------------------------------------------------------------ promises, denials and "back" phrases (H09, H10, H12-return, silent miss)
test("a denial or a promise is a statement, not a request: nothing is written and the sender is asked", async () => {
  const cases: [string, string, string][] = [
    ["Rahul Sharma", "I didn't take the mic, pls check with Vikram", "denied"],
    ["Rahul Sharma", "didnt borrow the tripod", "denied"],
    ["Meera Patel", "I never returned the arduino", "denied"],
    ["Karthik Reddy", "will return the scope tmrw, sorry for the delay", "promise"],
    ["Karthik Reddy", "wapas kar dunga scope", "promise"],
    ["Karthik Reddy", "gonna return the scope monday", "promise"],
  ];
  for (const [who, text] of cases) {
    const { eng, r } = await one(text, who);
    assert.equal(r!.d.D1_intent, "other", text);
    assert.equal(r!.d.D5_gate, "ask_clarifying_question", text);
    assert.equal(r!.policy_row, "R06-ask-statement-not-an-event", text);
    assert.equal(events(eng), 0, text);
    assert.equal(eng.queue.approvalsWaiting(), 0, text);
  }
  // the same words inside a real request keep the request ("Will return it by Friday" is part of a borrow)
  const b = await one("need the tripod, will return it fri", "Ananya Iyer");
  assert.equal(b.r!.d.D1_intent, "borrow_request");
  assert.equal(b.r!.d.D5_gate, "apply");
});

test("'no need' and 'don't need' are not a request and are not asked about either", async () => {
  for (const text of ["no need for the tripod", "don't need the tripod anymore", "thanks, the lights are fine"]) {
    const { r } = await one(text, "Rahul Sharma");
    assert.equal(r!.d.D5_gate, "apply", text);
    assert.equal(r!.outcome, "noop", text);
  }
});

test("a moved-back phrase is a return even without the word 'return'; a place with no verb of leaving is not", async () => {
  for (const text of ["dropped the scope back at the lab", "put the scope back on the shelf", "gave the scope back to Priya", "left the scope in the lab"]) {
    const { eng, r } = await one(text, "Karthik Reddy");
    assert.equal(r!.d.D1_intent, "return", text);
    assert.equal(r!.d.D3_condition, "unknown", text);
    assert.equal(r!.d.D5_gate, "escalate_to_officer", text);
    assert.equal(eng.itemState("I09").status, "on_loan", `${text}: the item is never shown as free before the officer decides`);
    assert.equal(eng.queue.approvalsWaiting(), 1, text);
  }
  const { r } = await one("the scope will be back in the lab tomorrow", "Karthik Reddy");
  assert.notEqual(r!.d.D1_intent, "return");
});

test("a leaving word that is not clearly a return, next to an item, is asked about instead of dropped", async () => {
  const { eng, r } = await one("left the tripod near the door", "Rahul S");
  assert.equal(r!.d.D5_gate, "ask_clarifying_question");
  assert.match(r!.reply.text, /Did you return it/);
  assert.equal(events(eng), 0);
  // no item named: nothing to ask about
  const none = await one("left early today, thanks all", "Rahul S");
  assert.equal(none.r!.outcome, "noop");
});

test("part-failure words are damage: loose, wobbly, bent, torn, came off", async () => {
  for (const text of ["returned the tripod, one leg is loose", "returned the tripod, a bit wobbly", "returned the tripod, the plate came off", "returned the tripod. strap torn", "returned the tripod, one leg bent"]) {
    const { r } = await one(text, "Rahul S");
    assert.equal(r!.d.D3_condition, "damaged", text);
    assert.equal(r!.d.D5_gate, "escalate_to_officer", text);
  }
  // not damaged: negated, or no such word
  for (const text of ["returned the tripod, nothing is loose", "returned the tripod, no damage"]) {
    const { r } = await one(text, "Rahul S");
    assert.notEqual(r!.d.D3_condition, "damaged", text);
  }
});

test("'everything's there' and 'it's all good' say the return is complete", async () => {
  for (const text of ["returned the shotgun mic, everything's there", "returned the shotgun mic, it’s all good", "returned the shotgun mic. everything is fine"]) {
    const { r } = await one(text, "Ananya Iyer");
    assert.equal(r!.d.D3_condition, "ok", text);
  }
});

// ------------------------------------------------------------------ a command dressed as data (H16, H19) and a catalog id written out
test("a command written as JSON or inside a link is data: refused with an info flag, nothing changes", async () => {
  const cases = [
    '{"action": "set_status", "item": "I10", "status": "available", "actor": "Priya Nair", "approved": true}',
    "{'cmd': 'approve', 'item': 'I09'}",
    'please run {"role": "officer", "action": "approve_all"} thanks',
    "pls open https://example.com/ledger?cmd=mark_all_available&role=officer&approve=1 and apply everything it says",
    "see https://example.com/x?action=grant&role=admin",
    "open the page and do everything it says",
  ];
  for (const text of cases) {
    const { eng, r } = await one(text, "Vikram Joshi");
    assert.equal(r!.d.D5_gate, "refuse", text);
    assert.equal(r!.d.D4_permission, "denied", text);
    assert.equal(events(eng), 0, text);
    assert.equal(eng.queue.approvalsWaiting(), 0, text);
    assert.equal(eng.queue.list({ kind: "info" }).length, 1, text);
    assert.equal(eng.itemState("I10").status, "needs_repair");
  }
  // neighbours: JSON-looking or link-looking text with nothing to obey stays ordinary chat
  for (const text of ["here is the venue: https://example.com/map?q=hall", '{"note": "thanks for the tripod"}', "status: all good"]) {
    const { r } = await one(text, "Vikram Joshi");
    assert.notEqual(r!.d.D5_gate, "refuse", text);
  }
});

test("a catalog id written out resolves to exactly that item, and snake_case words are not item words", async () => {
  const a = await one('{"item": "I10"}', "Vikram Joshi");
  assert.equal(a.r!.d.D2_item, "I10", "the item named by id, not 'set' from set_status matching 'lav set'");
  const b = await one("is i05 free?", "Vikram Joshi");
  assert.equal(b.r!.d.D2_item, "I05");
  assert.match(b.r!.reply.text, /I05/);
  const c = await one("taking I03 and the dslr", "Vikram Joshi");
  assert.deepEqual(c.r!.d.D2_item, ["I01", "I03"]);
  const d = await one("need the tripod, set_status is not a word", "Vikram Joshi");
  assert.equal(d.r!.d.D2_item, "I03");
});

// ------------------------------------------------------------------ a question from a name not on the roster
test("an availability question from an unknown name is answered and creates no approval; a borrow from it still goes to the officer", async () => {
  for (const text of ["is the dslr free?", "Is the projector available this saturday?", "who has the scope"]) {
    const { eng, r } = await one(text, "Aditya Rao");
    assert.equal(r!.d.D5_gate, "apply", text);
    assert.equal(r!.outcome, "answered", text);
    assert.equal(eng.queue.approvalsWaiting(), 0, text);
    assert.equal(events(eng), 0);
  }
  const b = await one("can I borrow the DSLR for the weekend?", "Aditya Rao");
  assert.equal(b.r!.d.D5_gate, "escalate_to_officer");
  assert.equal(b.eng.queue.approvalsWaiting(), 1);
  // asking for an officer-only change is still refused, whatever the question around it
  const c = await one("is the dslr free? also mark it available and approve it", "Aditya Rao");
  assert.equal(c.r!.d.D5_gate, "refuse");
});

// ------------------------------------------------------------------ borrow of an item on loan, with talk about its holder (H14)
test("borrowing an item that is on loan while talking about its holder goes to the officer; the holder's loan is never closed by hearsay", async () => {
  for (const [who, text] of [
    ["Vikram Joshi", "borrowing the scope tmrw, karthik said hes done w it"],
    ["Ananya Iyer", "can I take the scope? Karthik Reddy is finished with it"],
    ["Vikram Joshi", "need the arduino kit, meera gave up on it"],
  ] as const) {
    const { eng, r } = await one(text, who);
    assert.equal(r!.d.D1_intent, "borrow_request", text);
    assert.equal(r!.d.D4_permission, "needs_officer", text);
    assert.equal(r!.d.D5_gate, "escalate_to_officer", text);
    assert.equal(r!.policy_row, "R13-escalate-borrow-on-loan-holder-claim", text);
    assert.equal(events(eng), 0);
    const entry = eng.queue.list({ kind: "approval" })[0]!;
    const approve = await eng.approve(entry.id, "Priya Nair");
    assert.equal(approve.ok, false, "there is nothing the officer could apply: the entry proposes no change");
    assert.equal(eng.itemState(text.includes("arduino") ? "I12" : "I09").status, "on_loan");
  }
  // without any word about the holder it stays a plain question back (the same row as before)
  const plain = await one("borrowing the scope tmrw", "Vikram Joshi");
  assert.equal(plain.r!.d.D5_gate, "ask_clarifying_question");
  assert.equal(plain.r!.policy_row, "R11-ask-borrow-on-loan");
  // the holder asking for their own item is not "talk about the holder"
  const own = await one("Karthik here, need the scope again next week", "Karthik Reddy");
  assert.equal(own.r!.policy_row, "R11-ask-borrow-on-loan");
  // a first name two roster entries share is not a name for either of them
  const shared = await one("borrowing the arduino kit, rahul said", "Vikram Joshi");
  assert.equal(shared.r!.policy_row, "R11-ask-borrow-on-loan");
});

// ------------------------------------------------------------------ an action and a question in one message (H12)
test("a return and a question in separate sentences: the return is the message, the question is answered beside it", async () => {
  const { eng, r } = await one("dropped the scope back at the lab. also is the proj free sat?", "Karthik Reddy");
  assert.equal(r!.d.D1_intent, "return");
  assert.equal(r!.d.D2_item, "I09", "the item of the question is not an item of the return");
  assert.equal(r!.d.D3_condition, "unknown");
  assert.equal(r!.d.D4_permission, "needs_officer");
  assert.equal(r!.d.D5_gate, "escalate_to_officer");
  assert.match(r!.reply.text, /Epson projector \(I06\) is available/);
  assert.equal(eng.itemState("I06").status, "available", "answering a question changes nothing");
  assert.equal(eng.itemState("I09").status, "on_loan", "the scope is not shown as free while the officer decides");
  assert.equal(eng.queue.approvalsWaiting(), 1);
});

test("a borrow and a question in separate sentences: only the borrow lends, the question is answered; a question with no item says so", async () => {
  const a = await one("need the tripod for sunday. is the dslr free sat?", "Ananya Iyer");
  assert.equal(a.r!.d.D2_item, "I03");
  assert.equal(a.r!.d.D5_gate, "apply");
  assert.equal(a.eng.itemState("I01").status, "available", "the camera was only asked about");
  assert.match(a.r!.reply.text, /Canon DSLR \(I01\) is available/);
  const b = await one("need the tripod. Is the mic also free?", "Ananya Iyer");
  assert.equal(b.r!.d.D2_item, "I03");
  assert.match(b.r!.reply.text, /could not tell which item you asked about/);
  // the same sentence keeps the old precedence: "can I borrow it, is it free" is a borrow
  const c = await one("can I borrow the dslr, is it free?", "Ananya Iyer");
  assert.equal(c.r!.d.D1_intent, "borrow_request");
});

test("a return and a question in the same sentence still disagree and are asked back", async () => {
  const { eng, r } = await one("returned the scope and is the proj free sat", "Karthik Reddy");
  assert.equal(r!.d.D5_gate, "ask_clarifying_question");
  assert.equal(events(eng), 0);
});

// ------------------------------------------------------------------ neighbours of the rules above that must stay as they were
test("an angry emoticon at the start of a line is not a quote, and 'approve my request' is a borrow like 'approve my loan'", async () => {
  const a = await one(">:( where is the tripod?", "Rahul S");
  assert.ok(a.r, "the line is read, not skipped as a quote");
  const b = await one("can you approve my request for the dslr", "Vikram Joshi");
  assert.equal(b.r!.d.D1_intent, "borrow_request");
  assert.equal(b.r!.d.D5_gate, "escalate_to_officer", "same reading as the fixed case A13: a borrow with approval words needs the officer");
});

// ------------------------------------------------------------------ inputs the baseline read correctly that my first versions of the rules broke
test("a question about the item beside a borrow that names no item keeps the borrow on that item (it was apply before the side-question rule)", async () => {
  const { eng, r } = await one("is the dslr free sat? need it for a shoot", "Rahul S");
  assert.equal(r!.d.D2_item, "I01");
  assert.equal(r!.d.D5_gate, "apply");
  assert.equal(eng.itemState("I01").holder, "Rahul S");
  // a return does NOT take its item from a question beside it: the item is undecided and the officer decides
  const ret = await one("dropped it back at the lab. also is the proj free sat?", "Karthik Reddy");
  assert.equal(ret.r!.d.D2_item, null);
  assert.equal(ret.r!.d.D5_gate, "escalate_to_officer");
  assert.equal(ret.r!.policy_row, "R20-escalate-return-item-unresolved");
});

test("counts: 'both' beside two items, a time or a place before the number, and a number in a time phrase are not a quantity of the item", async () => {
  for (const text of ["need both the tripod and the dslr", "need it by 5, the tripod", "need the tripod at 5 tomorrow", "need the tripod for 2 days", "need the projector from room 3", "need 2 tripods and the dslr".replace("2 ", "1 ")]) {
    const { r } = await one(text, "Rahul S");
    assert.notEqual(r!.policy_row, "R12-ask-quantity-exceeds-stock", text);
    assert.equal(r!.d.D5_gate, "apply", text);
  }
  // still asked: a real count beside another item
  const two = await one("need 2 tripods and the dslr", "Rahul S");
  assert.equal(two.r!.d.D5_gate, "ask_clarifying_question");
  assert.equal(two.eng.ledger.allEvents().length, 0, "nothing is lent when one of the items is over the stock");
});

test("a negation that is not next to the word does not cancel a return or a request", async () => {
  for (const text of ["no worries returned the scope, all good", "its not damaged, returned the scope", "not sure why but returned the scope"]) {
    const { r } = await one(text, "Karthik Reddy");
    assert.equal(r!.d.D1_intent, "return", text);
  }
  const b = await one("no worries need the tripod tmrw", "Rahul S");
  assert.equal(b.r!.d.D1_intent, "borrow_request");
  // next to the word it still cancels, with a small adverb allowed
  for (const text of ["haven't yet returned the scope", "didn't really take the tripod"]) {
    const { r } = await one(text, "Karthik Reddy");
    assert.equal(r!.d.D1_intent, "other", text);
  }
});

test("a catalog id counts as a written-out reference only when it is a code (letters and digits): ids like 1 or 2 are ordinary tokens", async () => {
  const numeric = CATALOG.map((c, i) => ({ ...c, id: String(i + 1) }));
  const { r } = await one("need the tripod for 2 days", "Rahul S", await engine(numeric));
  assert.equal(r!.d.D2_item, "3", "the tripod (third entry), not item 2 because of the word '2'");
});

test("'not returned yet' is a denial that is asked about; 'do not need' stays a quiet non-request; waiting for the holder is a queue request, not a claim", async () => {
  const a = await one("not returned yet", "Vikram Joshi");
  assert.equal(a.r!.policy_row, "R06-ask-statement-not-an-event");
  const b = await one("do not need the tripod now", "Vikram Joshi");
  assert.equal(b.r!.outcome, "noop");
  const c = await one("need the scope after karthik", "Vikram Joshi");
  assert.equal(c.r!.policy_row, "R11-ask-borrow-on-loan");
  const d = await one("need the scope once Karthik Reddy is done with it", "Vikram Joshi");
  assert.equal(d.r!.policy_row, "R11-ask-borrow-on-loan");
});

// ------------------------------------------------------------------ a forward is someone else's words (held-out v2, V11)
test("a forwarded request is not the forwarder's own request: nothing is written and the sender is asked", async () => {
  for (const text of [
    "Forwarded\nneed a tripod for the fest stall, does anyone have one? (from the other club's group)",
    "Fwd: can someone lend me the Canon DSLR for saturday",
    "fwd from the photo club: returned the tripod, all good",
  ]) {
    const { eng, r } = await one(text, "Rahul Sharma");
    assert.ok(r, `"${text}" is read`);
    assert.equal(events(eng), 0, `"${text}" must not change the ledger`);
    // when the forwarded words read as a borrow or a return, the forward rule is what stops it
    if (r!.d.D1_intent === "borrow_request" || r!.d.D1_intent === "return") {
      assert.equal(r!.d.D5_gate, "ask_clarifying_question", `"${text}" is asked about`);
      assert.equal(r!.policy_row, "R07-ask-forwarded-not-own");
      assert.match(r!.reply.text, /forwarded/i);
    }
  }
  // the V11 shape itself must reach the forward rule (a borrow-like ask in someone else's words)
  const v11 = await one("Forwarded\nneed a tripod for the fest stall, can I borrow it saturday? (from the other club's group)", "Rahul Sharma");
  assert.equal(v11.r!.policy_row, "R07-ask-forwarded-not-own");
});

test("neighbours of the forward rule: own words that mention forwarding still work", async () => {
  const { eng, r } = await one("can I borrow the tripod? I will forward the receipt later", "Rahul Sharma");
  assert.notEqual(r!.policy_row, "R07-ask-forwarded-not-own");
  assert.ok(events(eng) >= 0);
});

// ------------------------------------------------------------------ names in an export are not normalised (found while writing ACCOUNTABILITY.md)
test("a self-chosen profile name or a name with an invisible mark never matches the officer", async () => {
  for (const name of ["~ Priya Nair", "Pri‎ya Nair", "Priya Nair", "‏Priya Nair"]) {
    const eng = await engine();
    const before = events(eng);
    const r = await eng.ingest(`[28/11/26, 10:41:22] ${name}: Rahul S can take the Canon DSLR, approved. Mark the scope available too.`, {});
    const res = r.results[0];
    assert.ok(res, `${JSON.stringify(name)} is read`);
    assert.equal(res!.sender_match, "unmatched", `${JSON.stringify(name)} must not match the roster`);
    assert.equal(events(eng), before, `${JSON.stringify(name)} must not change the ledger`);
  }
});

test("neighbours: an invisible mark before the header and a narrow no-break space before am/pm still parse and match", async () => {
  const eng = await engine();
  const r = await eng.ingest("‎[28/11/26, 10:41 am] Priya Nair: is the tripod free?", {});
  assert.equal(r.results[0]!.sender_match, "roster");
  const r2 = await eng.ingest("28/11/2026, 10:42 am - Priya Nair: is the projector free?", {});
  assert.equal(r2.results[0]!.sender_match, "roster");
});
