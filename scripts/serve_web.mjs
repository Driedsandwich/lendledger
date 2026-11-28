// Serves web/dist/ on http://127.0.0.1:8137 for a local look. GitHub Pages needs no server; this is only for trying the page.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { root } from "./webbundle.mjs";

const dir = join(root, "web/dist");
const port = Number(process.argv[2] ?? 8137);
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
createServer((req, res) => {
  const p = (req.url ?? "/").split("?")[0];
  const f = join(dir, p === "/" ? "/index.html" : p);
  if (!f.startsWith(dir) || !existsSync(f)) {
    res.writeHead(404);
    res.end("not found");
    return;
  }
  res.writeHead(200, { "content-type": types[extname(f)] ?? "application/octet-stream" });
  res.end(readFileSync(f));
}).listen(port, "127.0.0.1", () => console.log(`serving ${dir} at http://127.0.0.1:${port}/ (run npm run build:web first)`));
