// Bundles browser code with esbuild. The core imports node:crypto / node:fs / node:path; in the browser bundle they are
// swapped for src/web/sha256_shim.ts and src/web/node_stub.ts. src/core is not edited.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const swaps = {
  "node:crypto": join(root, "src/web/sha256_shim.ts"),
  "node:fs": join(root, "src/web/node_stub.ts"),
  "node:path": join(root, "src/web/node_stub.ts"),
};

const swapNodeModules = {
  name: "swap-node-modules",
  setup(b) {
    b.onResolve({ filter: /^node:(crypto|fs|path)$/ }, (args) => ({ path: swaps[args.path] }));
  },
};

/** options: { entry, format: "iife" | "esm", platform: "browser" | "neutral", outfile?: string } - write only when outfile is set. */
export async function bundleWeb({ entry, format = "iife", outfile, minify = false }) {
  return build({
    entryPoints: [entry],
    bundle: true,
    platform: "browser",
    format,
    target: "es2022",
    minify,
    logLevel: "warning",
    plugins: [swapNodeModules],
    write: Boolean(outfile),
    outfile,
    define: { "process.env.NODE_ENV": '"production"' },
  });
}
