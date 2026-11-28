// Runs the checker (tests/run_fixed.test.ts) on a case file that carries expected.state_after, the way the owner runs a held-out
// file (LL_CASES_FILE), and reads the report it writes. A good file must PASS on every end state, a deliberately wrong one must FAIL
// on every one: a check that cannot fail is not a check.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const runner = join(root, "dist-tests/run_fixed.test.js");
const out = join(root, ".tmp/state_after"); // .tmp/ is ignored by git
mkdirSync(out, { recursive: true });

function run(casesFile: string, name: string) {
  const results = join(out, `${name}.md`);
  const env: NodeJS.ProcessEnv = { ...process.env, LL_CASES_FILE: join(root, "tests/state_after", casesFile), LL_RESULTS_FILE: results };
  delete env.NODE_TEST_CONTEXT; // a child test run started from inside a test run must be a run of its own
  const p = spawnSync(process.execPath, ["--test", runner], { env, encoding: "utf8" });
  return { status: p.status, report: readFileSync(results, "utf8") };
}

test("end states that match: 6 of 6 PASS and the checker run passes", () => {
  const r = run("cases.json", "good");
  assert.match(r.report, /\*\*6 PASS, 0 FAIL\*\* in 6 case\(s\) that carry the field/);
  assert.equal(r.status, 0);
  assert.ok(!/^- end state:/m.test(r.report));
});

test("end states that are wrong, unknown or misspelled: every case FAILs and says why", () => {
  const r = run("cases_wrong.json", "wrong");
  assert.match(r.report, /\*\*0 PASS, 6 FAIL\*\*/);
  assert.notEqual(r.status, 0);
  for (const frag of ["items.I03.holder: got \"Rahul S\", expected \"Vikram Joshi\"", "info_flags: got 1, expected 0", "ledger_changed: got true", "items.I77: no such item", "unknown key \"approvls_waiting\"", "approvals_waiting: got 1, expected 0"]) {
    assert.ok(r.report.includes(frag), `report should say: ${frag}`);
  }
});
