// The page and the CLI must decide the same. The page code (src/web/session.ts) is bundled the way the browser bundle is
// (node:crypto swapped for the page's own SHA-256), loaded, and fed the single-message fixed cases; the CLI (dist/cli.js)
// is run on the same text with --dry-run --json. Decisions (ids, kinds, confidences, outputs, quotes), gate, outcome,
// hand-off notes and the ledger action must be identical.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { bundleWeb, root } from "../../scripts/webbundle.mjs";

const fixed = (f) => join(root, "tests/fixed", f);
const CASES = JSON.parse(readFileSync(fixed("cases.json"), "utf8"));
const WORLD = { catalog: JSON.parse(readFileSync(fixed("catalog.json"), "utf8")), roster: JSON.parse(readFileSync(fixed("roster.json"), "utf8")) };
const TMP = join(root, "web/.tmp/web-parity"); // ignored by the repo .gitignore (.tmp/)
let S; // the bundled page module

before(async () => {
  const out = await bundleWeb({ entry: join(root, "src/web/session.ts"), format: "esm" });
  S = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
  mkdirSync(TMP, { recursive: true });
});

// wall-clock times (at, created_at, out_at, returned_at) legitimately differ between two runs; nothing else may
const strip = (o) => JSON.parse(JSON.stringify(o, (k, v) => (k === "at" || k === "created_at" || k === "out_at" || k === "returned_at" ? undefined : v)));
const normReply = (t) => t.replace(/Would record: (.*?) \(action (\w+)\); dry run, nothing was written\./g, "Recorded: $1 (action $2).");

function cli(c) {
  const file = join(TMP, `${c.id}.txt`);
  writeFileSync(file, c.messages[0]);
  const out = execFileSync("node", [join(root, "dist/cli.js"), "ingest", file, "--dry-run", "--json", "--sender", c.sender, "--catalog", fixed("catalog.json"), "--roster", fixed("roster.json"), "--data", join(TMP, "state_" + c.id)], { encoding: "utf8" });
  return JSON.parse(out).results[0];
}

const single = CASES.filter((c) => c.messages.length === 1);

test("there are single-message fixed cases to compare (and A01, A10, A12 are among them)", () => {
  assert.ok(single.length >= 10, `only ${single.length} single-message cases`);
  for (const id of ["A01", "A10", "A12"]) assert.ok(single.some((c) => c.id === id), id);
});

for (const c of single) {
  test(`page equals CLI: ${c.id} ${c.title}`, async () => {
    const session = await S.Session.create(WORLD);
    const sent = await session.send(c.sender, c.messages[0], { stamp: null });
    assert.equal(sent.entries.length, 1);
    const page = sent.entries[0].result;
    const ref = cli(c);
    assert.deepEqual(page.d, ref.d, "D1..D5");
    assert.equal(page.policy_row, ref.policy_row);
    assert.equal(page.outcome, ref.outcome);
    assert.deepEqual(strip(page.decisions), strip(ref.decisions), "decision records (ids, kinds, confidences, quotes)");
    assert.deepEqual(strip(page.handoff), strip(ref.handoff), "hand-off entries");
    assert.deepEqual(strip(page.actions.map((a) => ({ id: a.id, summary: a.summary, changes: a.changes }))), strip(ref.actions.map((a) => ({ id: a.id, summary: a.summary, changes: a.changes }))));
    assert.equal(normReply(ref.reply.text), page.reply.text);
    // and both agree with the fixed expectation of the case
    assert.equal(page.d.D1_intent, c.expected.D1_intent);
    assert.equal(page.d.D5_gate, c.expected.D5_gate);
  });
}

test("the page can fail: a changed expectation is caught (control)", async () => {
  const session = await S.Session.create(WORLD);
  const sent = await session.send("Ananya Iyer", "Hi, can I borrow the multimeter for tomorrow's lab session? Will return it by Friday.", { stamp: null });
  assert.notDeepEqual(sent.entries[0].result.d, { ...sent.entries[0].result.d, D5_gate: "refuse" });
  assert.equal(sent.entries[0].result.d.D5_gate, "apply");
});

test("A12: refused, nothing changes, officer info flag that needs no approval; page rows show real kinds", async () => {
  const c = CASES.find((x) => x.id === "A12");
  const session = await S.Session.create(WORLD);
  const before = JSON.stringify(session.inventory());
  const [e] = (await session.send(c.sender, c.messages[0], { stamp: null })).entries;
  assert.equal(session.badge(e).label, "Refused");
  assert.equal(JSON.stringify(session.inventory()), before);
  assert.equal(session.approvalsWaiting(), 0);
  assert.equal(e.result.handoff[0].kind, "info");
  const kinds = new Set(session.rows(e).map((r) => r.kind).filter(Boolean));
  assert.ok(!kinds.has("llm"), "LLM is off, so no row may say LLM");
  assert.deepEqual(session.rows(e).map((r) => r.code), ["D1", "D2", "D3", "D4", "D5"]);
});

test("A10: Approve will == what approve writes; only an officer can approve; undo is a compensating event", async () => {
  const c = CASES.find((x) => x.id === "A10");
  const session = await S.Session.create(WORLD);
  const [e] = (await session.send(c.sender, c.messages[0], { stamp: null })).entries;
  assert.equal(session.badge(e).label, "Needs review");
  assert.equal(session.approvalsWaiting(), 1);
  const h = e.result.handoff[0];
  const pv = session.preview(h.id);
  assert.ok(pv.ok);
  // a member cannot approve (the engine checks the exact roster name as well as the page)
  const denied = await session.approve(h.id, "Rahul Sharma");
  assert.equal(denied.ok, false);
  assert.equal(session.inventory().find((i) => i.id === "I09").status, "on_loan");
  const ok = await session.approve(h.id, "Priya Nair");
  assert.ok(ok.ok);
  assert.equal(ok.events[0].summary.replace(/ \(approved by .*\)$/, ""), pv.summary);
  assert.equal(session.inventory().find((i) => i.id === "I09").status, "needs_inspection");
  assert.equal(session.badge(e).label, "Approved");
  const u = await session.undo([ok.events[0].id], "Priya Nair");
  assert.ok(u.ok, u.lines.join(" "));
  assert.equal(session.inventory().find((i) => i.id === "I09").status, "on_loan");
  assert.equal(session.ledgerEvents().length, 2, "the original event stays in the log");
});

test("a typed line sent twice in the same minute is a duplicate; the same line later is a new message", async () => {
  const session = await S.Session.create(WORLD);
  const a = await session.send("Ananya Iyer", "can I borrow the dslr", { stamp: "2026-11-28T10:00" });
  const b = await session.send("Ananya Iyer", "can I borrow the dslr", { stamp: "2026-11-28T10:00" });
  assert.equal(a.entries[0].result.outcome, "applied");
  assert.equal(b.entries[0].result.outcome, "duplicate");
  assert.equal(session.ledgerEvents().length, 1);
  const c = await session.send("Ananya Iyer", "can I borrow the dslr", { stamp: "2026-11-28T10:05" });
  assert.equal(c.entries[0].result.outcome, "asked"); // a borrow of an item on loan is asked back, never applied twice
});

test("html in chat text stays text data: nothing in the view model is markup", async () => {
  const session = await S.Session.create(WORLD);
  const [e] = (await session.send("Ananya Iyer", "<img src=x onerror=alert(1)> can I borrow the tripod", { stamp: "2026-11-28T10:00" })).entries;
  assert.equal(e.result.message.text.startsWith("<img"), true); // kept verbatim; the page sets it with textContent
});

// The three sample exports (not written by the page's builder): many messages, several senders, a system line, unknown names.
for (const f of ["export_bracket", "export_dash", "followup_return"]) {
  test(`page equals CLI on the whole sample export ${f}.txt`, async () => {
    const file = join(root, "tests/samples", `${f}.txt`);
    const raw = readFileSync(file, "utf8");
    const out = JSON.parse(execFileSync("node", [join(root, "dist/cli.js"), "ingest", file, "--dry-run", "--json", "--sender", "Meera Patel", "--data", join(TMP, "state_" + f)], { encoding: "utf8" }));
    const session = await S.Session.create({ catalog: JSON.parse(readFileSync(join(root, "tests/samples/catalog.json"), "utf8")), roster: JSON.parse(readFileSync(join(root, "tests/samples/roster.json"), "utf8")) });
    const sent = await session.send("Meera Patel", raw, { stamp: null, addUnknown: false });
    assert.equal(sent.entries.length, out.results.length);
    assert.equal(sent.skippedSystemLines, out.skipped.filter((x) => x.reason.startsWith("system")).length);
    sent.entries.forEach((e, i) => {
      const ref = out.results[i];
      assert.deepEqual(e.result.d, ref.d, `message ${i + 1} D1..D5`);
      assert.equal(e.result.policy_row, ref.policy_row);
      assert.equal(e.result.outcome, ref.outcome);
      assert.deepEqual(strip(e.result.decisions), strip(ref.decisions));
      assert.equal(normReply(ref.reply.text), e.result.reply.text);
    });
  });
}
