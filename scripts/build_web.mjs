// Builds the static demo page into web/dist/: app.js (one file, the engine included), index.html, style.css, palette.css.
// Open web/dist/ from any static server (GitHub Pages included). Paths are relative; there is no external request.
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { bundleWeb, root } from "./webbundle.mjs";

const out = join(root, "web/dist");
mkdirSync(out, { recursive: true });
await bundleWeb({ entry: join(root, "web/app.ts"), format: "iife", outfile: join(out, "app.js") });
for (const f of ["index.html", "style.css", "palette.css"]) copyFileSync(join(root, "web", f), join(out, f));
console.log(`web build ok: web/dist/ (app.js ${Math.round(statSync(join(out, "app.js")).size / 1024)} KB)`);
