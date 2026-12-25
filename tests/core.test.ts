import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { ActionLedger, DisabledLlmWorker, GitHubBackend, HandoffQueue, MemoryBackend, askLlm, capLlmConfidence, evaluatePolicy, validatePolicy, type ActionDraft, type PolicyTable } from "../src/core";
import { FlakyBackend } from "./helpers";

const root = fileURLToPath(new URL("../", import.meta.url));

const baseline = { "box:1": { label: "tripod", status: "available" } };
function draft(key: string, status: string, extra: Partial<ActionDraft> = {}): ActionDraft {
  return {
    idempotency_key: key,
    summary: `set status ${status}`,
    changes: [{ entity: "box:1", after: { label: "tripod", status } }],
    decision_ids: ["d_x"],
    actor: "system",
    source: { message_id: "m_1", quote: "taking the tripod" },
    at: "2026-11-28T10:00:00.000Z",
    ...extra,
  };
}

test("same idempotency key writes once", async () => {
  const backend = new MemoryBackend();
  const ledger = await ActionLedger.open(backend, baseline);
  const a = await ledger.commit(draft("k1", "on_loan"));
  const b = await ledger.commit(draft("k1", "on_loan"));
  assert.equal(a.status, "committed");
  assert.equal(b.status, "duplicate");
  assert.equal(backend.commits.length, 1);
  assert.equal(ledger.get("box:1").version, 1);
});

test("undo writes a compensating event, keeps history, restores state", async () => {
  const backend = new MemoryBackend();
  const ledger = await ActionLedger.open(backend, baseline);
  const res = await ledger.commit(draft("k1", "on_loan"));
  assert.equal(res.status, "committed");
  if (res.status !== "committed") return;
  const undo = await ledger.undo(res.event.id, "Priya Nair", "2026-11-28T11:00:00.000Z");
  assert.equal(undo.status, "compensated");
  assert.equal((ledger.get("box:1").data as { status: string }).status, "available");
  assert.equal(ledger.allEvents().length, 2, "the original event is still in the log");
  assert.equal(ledger.allEvents()[0]!.id, res.event.id);
  assert.equal(ledger.allEvents()[1]!.type, "compensation");
  assert.equal(ledger.allEvents()[1]!.compensates, res.event.id);
  assert.equal((await ledger.undo(res.event.id, "Priya Nair", "2026-11-28T11:05:00.000Z")).status, "already_undone");
  assert.equal(ledger.verify().ok, true);
});

test("undo is refused with a diff when the item changed after the action", async () => {
  const ledger = await ActionLedger.open(new MemoryBackend(), baseline);
  const first = await ledger.commit(draft("k1", "on_loan"));
  await ledger.commit(draft("k2", "needs_inspection"));
  assert.equal(first.status, "committed");
  if (first.status !== "committed") return;
  const undo = await ledger.undo(first.event.id, "Priya Nair", "2026-11-28T11:00:00.000Z");
  assert.equal(undo.status, "refused");
  if (undo.status !== "refused") return;
  assert.equal(undo.diff.length, 1);
  assert.equal(undo.diff[0]!.version_after_action, 1);
  assert.equal(undo.diff[0]!.version_now, 2);
  assert.equal((ledger.get("box:1").data as { status: string }).status, "needs_inspection", "nothing was overwritten");
});

test("stale expected version is a conflict, not an overwrite", async () => {
  const ledger = await ActionLedger.open(new MemoryBackend(), baseline);
  await ledger.commit(draft("k1", "on_loan"));
  const res = await ledger.commit(draft("k2", "available", { expect: { "box:1": 0 } }));
  assert.equal(res.status, "conflict");
});

test("write failed before reaching the backend: pending, locked, then rewritten once", async () => {
  const flaky = new FlakyBackend();
  const ledger = await ActionLedger.open(flaky, baseline);
  flaky.mode = "fail_before_write";
  const res = await ledger.commit(draft("k1", "on_loan"));
  assert.equal(res.status, "pending");
  assert.equal(ledger.get("box:1").version, 0, "state does not move on an unconfirmed write");
  assert.equal((await ledger.commit(draft("k2", "needs_repair"))).status, "conflict", "a locked entity is not touched");
  flaky.mode = "ok";
  const rec = await ledger.recover();
  assert.deepEqual(rec.map((r) => r.outcome), ["rewritten"]);
  assert.equal((await flaky.readLog()).trim().split("\n").length, 1);
  assert.equal(ledger.get("box:1").version, 1);
});

test("write reached the backend but the answer timed out: recover finds it and does not write twice", async () => {
  const flaky = new FlakyBackend();
  const ledger = await ActionLedger.open(flaky, baseline);
  flaky.mode = "fail_after_write";
  const res = await ledger.commit(draft("k1", "on_loan"));
  assert.equal(res.status, "pending");
  flaky.mode = "ok";
  const attemptsBefore = flaky.writeAttempts;
  const rec = await ledger.recover();
  assert.deepEqual(rec.map((r) => r.outcome), ["found_in_backend"]);
  assert.equal(flaky.writeAttempts, attemptsBefore, "no second write was attempted");
  assert.equal((await flaky.readLog()).trim().split("\n").length, 1, "exactly one line in the backend");
  assert.equal(ledger.get("box:1").version, 1);
});

test("a hanging backend becomes pending by time-out", async () => {
  const flaky = new FlakyBackend();
  const ledger = await ActionLedger.open(flaky, baseline, { timeoutMs: 30 });
  flaky.mode = "hang";
  const res = await ledger.commit(draft("k1", "on_loan"));
  assert.equal(res.status, "pending");
  if (res.status === "pending") assert.match(res.reason, /timed out/);
});

test("reopening from the log reproduces the state (replay)", async () => {
  const backend = new MemoryBackend();
  const a = await ActionLedger.open(backend, baseline);
  await a.commit(draft("k1", "on_loan"));
  await a.commit(draft("k2", "available"));
  const b = await ActionLedger.open(backend, baseline);
  assert.equal(b.get("box:1").version, 2);
  assert.equal(b.verify().ok, true);
});

const toy: PolicyTable = {
  version: 1,
  fallback: { id: "F", gate: "escalate", description: "fallback" },
  rows: [
    { id: "A", description: "high never auto", when: { impact: ["high"] }, gate: "escalate" },
    { id: "B", description: "medium sure", when: { impact: ["medium"], confidence_gte: 0.8 }, gate: "apply" },
    { id: "C", description: "medium unsure", when: { impact: ["medium"], confidence_lt: 0.8 }, gate: "ask" },
  ],
};

test("policy table: first match wins and the row id is returned", () => {
  assert.deepEqual(evaluatePolicy(toy, { impact: "high", confidence: 1, flags: [] }).policy_row, "A");
  assert.equal(evaluatePolicy(toy, { impact: "medium", confidence: 0.8, flags: [] }).gate, "apply");
  assert.equal(evaluatePolicy(toy, { impact: "medium", confidence: 0.79, flags: [] }).policy_row, "C");
  assert.equal(evaluatePolicy(toy, { impact: "low", confidence: 1, flags: [] }).policy_row, "F");
  assert.deepEqual(validatePolicy(toy), []);
  assert.equal(validatePolicy({ ...toy, rows: [...toy.rows, toy.rows[0]!] }).length, 1, "duplicate row ids are reported");
});

test("LLM worker is off by default and cannot raise confidence above the apply line", async () => {
  const off = new DisabledLlmWorker();
  assert.equal(await askLlm(off, { type: "intent", text: "x", options: ["a"] }), null);
  assert.ok(capLlmConfidence(true) < 0.8 && capLlmConfidence(false) < capLlmConfidence(true));
  const rogue = { enabled: true, name: "rogue", classify: async () => ({ value: "not-an-option" }) };
  assert.equal(await askLlm(rogue, { type: "intent", text: "x", options: ["a"] }), null, "answers outside the closed list are discarded");
});

test("hand-off queue keeps info flags apart from approvals", () => {
  const q = new HandoffQueue();
  const base = { created_at: "t", source: { message_id: "m", sender: "s", sender_role: "member", quote: "q" }, decision_ids: [], flags: [], notes: [], proposal: null };
  q.add({ ...base, kind: "approval", reason: "r1", policy_row: "P1" });
  q.add({ ...base, kind: "info", reason: "possible instruction injection", policy_row: "P2" });
  q.add({ ...base, kind: "info", reason: "possible instruction injection", policy_row: "P2" });
  assert.equal(q.list().length, 2, "same entry is not added twice");
  assert.equal(q.approvalsWaiting(), 1, "info flags need no approval");
});

test("GitHub backend speaks the contents API (fake fetch, no network)", async () => {
  const calls: { url: string; method: string; body?: Record<string, unknown> }[] = [];
  let stored = "";
  const fakeFetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ url, method, body });
    if (method === "GET") {
      if (!stored) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ content: Buffer.from(stored).toString("base64"), sha: "sha1" }), { status: 200 });
    }
    stored = Buffer.from(String(body!.content), "base64").toString("utf8");
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const gh = new GitHubBackend({ repo: "o/r", path: "ledger.jsonl", token: "test-not-a-secret", fetchImpl: fakeFetch });
  await gh.appendEvent(JSON.stringify({ id: "a_1" }), "Lend tripod [action a_1]", "a_1");
  assert.equal(await gh.hasAction("a_1"), true);
  assert.equal(await gh.hasAction("a_2"), false);
  const put = calls.find((c) => c.method === "PUT")!;
  assert.match(String(put.body!.message), /a_1/);
  assert.match(put.url, /repos\/o\/r\/contents\/ledger\.jsonl$/);
});

// ---- the core must not depend on any product ----
function importsProduct(source: string): boolean {
  return /from\s+["'][^"']*lendledger[^"']*["']/.test(source);
}
test("src/core imports nothing from src/lendledger (with a control that the check can fail)", () => {
  assert.equal(importsProduct('import { x } from "../lendledger/engine";'), true, "control: the check finds a bad import");
  const files = readdirSync(join(root, "src/core")).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length >= 7, `checked ${files.length} core files`);
  for (const f of files) assert.equal(importsProduct(readFileSync(join(root, "src/core", f), "utf8")), false, `${f} imports a product`);
});

// ---- time limits: a server that sends the headers and then stops must not hold the caller ----
/** A loopback server that answers 200, sends the first bytes of a body and then nothing more. */
async function stalledServer(): Promise<{ url: string; closed: () => Promise<boolean>; stop: () => void }> {
  let gone!: () => void;
  const hungUp = new Promise<void>((r) => (gone = r));
  const server = createServer((req, res) => {
    res.on("close", () => gone());
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    closed: () => Promise.race([hungUp.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 1000))]),
    stop: () => { server.closeAllConnections(); server.close(); },
  };
}

test("the ledger read gives up, and hangs up, when the answer stops halfway", { timeout: 4000 }, async () => {
  const s = await stalledServer();
  try {
    const gh = new GitHubBackend({ repo: "o/r", path: "ledger.jsonl", token: "test-not-a-secret", apiBase: s.url, timeoutMs: 200 });
    await assert.rejects(gh.readLog(), /timed out after 200 ms/);
    assert.equal(await s.closed(), true, "the connection was left open");
  } finally {
    s.stop();
  }
});
