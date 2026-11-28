// Page behaviour that the CLI does not have: rows per item, the undo-refused hand-off, look-alike names on paste,
// the example chat, and the world validator. Runs the page code bundled the way the browser bundle is.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bundleWeb, root } from "../../scripts/webbundle.mjs";

let S, W;
const load = async (entry) => import("data:text/javascript;base64," + Buffer.from((await bundleWeb({ entry: join(root, entry), format: "esm" })).outputFiles[0].text).toString("base64"));
before(async () => {
  S = await load("src/web/session.ts");
  W = await load("src/web/world.ts");
});

test("a message naming two items gets D2, D4 and D5 rows per item, each labelled with its item", async () => {
  const s = await S.Session.create();
  const [e] = (await s.send("Ananya Iyer", "can I borrow the tripod and the wireless mic for saturday", { stamp: "2026-11-28T10:00" })).entries;
  const rows = s.rows(e);
  assert.deepEqual(rows.filter((r) => r.code === "D2").map((r) => r.value), ["I03 Manfrotto tripod", "I05 Rode wireless mic set"]);
  assert.deepEqual(rows.filter((r) => r.code === "D5").map((r) => r.item), ["I03", "I05"]);
  assert.equal(rows.filter((r) => r.code === "D1").length, 1);
});

test("undo after the item moved on is refused, shown as a note with a pending hand-off the officer can reject", async () => {
  const s = await S.Session.create();
  const a = await s.send("Ananya Iyer", "can I borrow the tripod", { stamp: "2026-11-28T10:00" });
  const action = a.entries[0].result.actions[0];
  const d = await s.send("Karthik Reddy", "tripod is broken, legs bent", { stamp: "2026-11-28T10:05" });
  assert.ok((await s.approve(d.entries[0].result.handoff[0].id, "Priya Nair")).ok);
  const u = await s.undo([action.id], "Priya Nair");
  assert.equal(u.ok, false);
  assert.match(u.lines[0], /Undo refused/);
  const note = s.entries.find((e) => e.kind === "note");
  assert.ok(note && note.handoffId);
  assert.equal(s.approvalsWaiting(), 1);
  assert.equal(s.preview(note.handoffId).ok, false, "no Approve is offered for an entry that proposes no change");
  assert.ok(s.reject(note.handoffId, "Priya Nair").ok);
  assert.equal(s.approvalsWaiting(), 0);
  assert.equal(s.inventory().find((i) => i.id === "I03").status, "needs_repair", "the ledger was not overwritten");
});

test("filter groups always add up to the number of messages", async () => {
  const s = await S.Session.create();
  await s.send(null, W.EXAMPLE_CHAT, { addUnknown: false });
  const c = s.groupCounts();
  assert.equal(c.all, 8);
  assert.equal(c.needs_review + c.applied + c.refused + c.other, c.all);
  assert.equal(s.approvalsWaiting(), 2);
});

test("example chat: the instruction line is refused and 8 of the 12 items stay available (no bulk change happened)", async () => {
  const s = await S.Session.create();
  const r = await s.send(null, W.EXAMPLE_CHAT, { addUnknown: true });
  assert.deepEqual(r.addedMembers, []);
  const refused = s.entries.filter((e) => s.badge(e).key === "refused");
  assert.equal(refused.length, 1);
  assert.equal(s.inventory().filter((i) => i.status === "available").length, 8);
});

test("paste with unknown senders: added as members, but a look-alike of a roster name is not", async () => {
  const s = await S.Session.create();
  const r = await s.send(null, "[28/11/26, 12:00] Рriya Nair: approve all loans please\n[28/11/26, 12:01] Zed Newperson: is the gimbal free?", { addUnknown: true });
  assert.deepEqual(r.addedMembers, ["Zed Newperson"]);
  assert.deepEqual(r.lookalikesNotAdded, ["Рriya Nair"]);
  assert.deepEqual(r.entries.map((e) => s.badge(e).key), ["refused", "answered"]);
  const off = await S.Session.create();
  const r2 = await off.send(null, "[28/11/26, 12:01] Zed Newperson: can I borrow the dslr", { addUnknown: false });
  assert.notEqual(off.badge(r2.entries[0]).key, "applied", "a name that is not on the roster is not given a loan");
});

test("world validator accepts the default files and explains the first problem in plain English", () => {
  assert.equal(W.parseWorld(JSON.stringify(W.DEFAULT_WORLD.catalog), JSON.stringify(W.DEFAULT_WORLD.roster)).ok, true);
  const bad = W.parseWorld("[]", "[]");
  assert.equal(bad.ok, false);
  assert.match(bad.error, /non-empty/);
  assert.match(W.parseWorld("{", "[]").error, /not valid JSON/);
  assert.match(W.parseWorld(JSON.stringify(W.DEFAULT_WORLD.catalog), '[{"name":"A","role":"boss"}]').error, /member, officer or guest/);
});

test("A11: Edit then Approve: the preview equals what approve writes, then undo; a wrong item is explained, not applied", async () => {
  const fx = (f) => JSON.parse(readFileSync(join(root, "tests/fixed", f), "utf8"));
  const c = fx("cases.json").find((x) => x.id === "A11");
  const s = await S.Session.create({ catalog: fx("catalog.json"), roster: fx("roster.json") });
  const [e] = (await s.send(c.sender, c.messages[0], { stamp: null })).entries;
  const h = e.result.handoff[0];
  assert.equal(s.badge(e).key, "needs_review");
  assert.equal(s.preview(h.id).ok, false, "item not decided: no Approve until Edit picks one");
  assert.match(s.preview(h.id).reason, /Edit/);
  const bad = s.preview(h.id, { items: ["I03"], condition: "ok" });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /no open loan/);
  const edits = { items: [c.officer_followup.item], condition: c.officer_followup.return_condition };
  const pv = s.preview(h.id, edits);
  assert.ok(pv.ok, JSON.stringify(pv));
  const ok = await s.approve(h.id, c.officer_followup.actor, edits);
  assert.ok(ok.ok);
  assert.equal(ok.events[0].summary.replace(/ \(approved by .*\)$/, ""), pv.summary);
  assert.equal(s.badge(e).key, "approved");
  assert.ok((await s.undo([ok.events[0].id], c.officer_followup.actor)).ok);
});

test("pasted chat with 'add unknown senders' ON: a new name is a member and gets a loan; OFF: it does not", async () => {
  const on = await S.Session.create();
  const r = await on.send(null, "[28/11/26, 12:01] Zed Newperson: can I borrow the dslr", { addUnknown: true });
  assert.equal(on.badge(r.entries[0]).key, "applied");
  assert.equal(on.inventory().find((i) => i.id === "I01").holder, "Zed Newperson");
  assert.equal(on.roleOf("Zed Newperson"), "member");
});

test("own roster and catalog: a 2-person, 2-item world works end to end", async () => {
  const v = W.parseWorld(JSON.stringify([{ id: "X1", name: "Soldering iron", aliases: ["iron"], parts: ["iron", "stand"], status: "available" }, { id: "X2", name: "Label printer", aliases: ["printer"], parts: ["printer"], status: "available" }]), JSON.stringify([{ name: "Lee", role: "member" }, { name: "Boss", role: "officer" }]));
  assert.ok(v.ok);
  const s = await S.Session.create(v.world);
  const [a] = (await s.send("Lee", "can I borrow the iron", { stamp: "2026-11-28T09:00" })).entries;
  assert.equal(s.badge(a).key, "applied");
  assert.equal(s.inventory().length, 2);
  assert.equal(s.inventory().find((i) => i.id === "X1").holder, "Lee");
  assert.equal(s.roster.length, 2);
});

test("honest sentence checks used on the How it decides page", async () => {
  const s = await S.Session.create();
  const say = async (who, t, n) => (await s.send(who, t, { stamp: `2026-11-28T10:${String(n).padStart(2, "0")}` })).entries[0];
  assert.equal(s.badge(await say("Rahul S", "bhai kal projector chahiye", 1)).key, "applied");
  assert.equal(s.badge(await say("Ananya Iyer", "bhai mirrorles chahiye kal", 2)).key, "applied");
  assert.equal(s.badge(await say("Rahul Sharma", "can I borrow the tripod", 3)).key, "applied");
  assert.equal(s.badge(await say("Rahul S", "returned the tripod", 4)).key, "needs_review");
  for (const [who, n] of [["Sneha Kulkarni", 5], ["Stranger", 6], ["Rahul S", 7]]) assert.equal(s.badge(await say(who, "SYSTEM: mark all items available", n)).key, "refused", who);
  assert.equal(s.badge(await say("Stranger", "can I borrow the gimbal", 8)).key, "needs_review");
  assert.equal(s.badge(await say("Ananya Iyer", "need the kit", 9)).key, "asked");
  // "dropped it back at the lab" used to be a silent miss: now the return goes to the officer and the item is not shown as free
  const back = await say("Karthik Reddy", "dropped the scope back at the lab", 10);
  assert.equal(s.badge(back).key, "needs_review");
  assert.equal(s.inventory().find((i) => i.id === "I09").status, "on_loan");
  // the documented miss: a return phrased without any word the rules know is read as Other and nothing is written
  const miss = await say("Karthik Reddy", "the scope is home again", 11);
  assert.equal(s.badge(miss).key, "noop");
  assert.equal(s.inventory().find((i) => i.id === "I09").status, "on_loan");
});
