// The page's SHA-256 must equal Node's for every input the core can hash, or ids would silently differ from the CLI's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash as nodeHash } from "node:crypto";
import { join } from "node:path";
import { bundleWeb, root } from "../../scripts/webbundle.mjs";

async function loadShim() {
  const out = await bundleWeb({ entry: join(root, "src/web/sha256_shim.ts"), format: "esm" });
  const code = out.outputFiles[0].text;
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

test("browser sha256 equals node:crypto on edge lengths, unicode and the id separator", async () => {
  const { createHash } = await loadShim();
  const inputs = ["", "abc", "a".repeat(55), "a".repeat(56), "a".repeat(63), "a".repeat(64), "a".repeat(65), "a".repeat(119), "a".repeat(120), "a".repeat(1000),
    "Rahul S␟28/11/26␟returned the tripod, one leg is loose 😬", "Привет Priya Nair (Cyrillic Р)", "tab\tnew\nline\r\n", "\u0000nul", "x".repeat(4001)];
  for (const s of inputs) {
    assert.equal(createHash("sha256").update(s, "utf8").digest("hex"), nodeHash("sha256").update(s, "utf8").digest("hex"), `input of ${s.length} chars`);
  }
  // control: the check can fail
  assert.notEqual(createHash("sha256").update("abc", "utf8").digest("hex"), nodeHash("sha256").update("abd", "utf8").digest("hex"));
});
