// Bundles the CLI and the tests with esbuild. Type checking is done separately by tsc --noEmit.
import { build } from "esbuild";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const common = { bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "warning" };

await build({
  ...common,
  entryPoints: [join(root, "src/cli.ts")],
  outfile: join(root, "dist/cli.js"),
  banner: { js: "#!/usr/bin/env node" },
});

const tests = readdirSync(join(root, "tests"))
  .filter((f) => f.endsWith(".test.ts"))
  .map((f) => join(root, "tests", f));
if (tests.length > 0) {
  await build({ ...common, entryPoints: tests, outdir: join(root, "dist-tests") });
}
console.log("build ok: dist/cli.js" + (tests.length ? ` + ${tests.length} test bundle(s)` : ""));
