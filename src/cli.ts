// lendledger CLI
//   lendledger ingest <file> --dry-run|--apply   read a chat export (or one message with --sender) and decide
//   lendledger undo <action-id> --as <officer>    write a compensating event
//   lendledger replay                             rebuild the state from the event log and check it
//   lendledger explain <action-id>                show why an action happened
//   lendledger queue | approve <entry-id> --as <officer> [--item I12] [--condition ok] | reject <entry-id> --as <officer>
// Nothing is written unless --apply (ingest) or a command that is itself a write (undo, approve, reject) is used.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { FileBackend, GitHubBackend, MemoryBackend, type Decision, type HandoffEntry, type Journal, type LedgerBackend, type ActionEvent } from "./core";
import { Engine, type MessageRecord, type ProcessResult } from "./lendledger/engine";
import type { CatalogItem, Condition, RosterEntry } from "./lendledger/types";

interface Args {
  pos: string[];
  flags: Map<string, string | true>;
}

function parseArgs(argv: string[]): Args {
  const pos: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (["dry-run", "apply", "json", "help"].includes(key)) flags.set(key, true);
      else if (next !== undefined && !next.startsWith("--")) {
        flags.set(key, next);
        i++;
      } else flags.set(key, true);
    } else pos.push(a);
  }
  return { pos, flags };
}

const flag = (a: Args, k: string): string | undefined => {
  const v = a.flags.get(k);
  return typeof v === "string" ? v : undefined;
};

function fail(msg: string): never {
  console.error(`lendledger: ${msg}`);
  process.exit(2);
}

const USAGE = `usage:
  lendledger ingest <file> (--dry-run | --apply) [--sender "Name"] [--json]
  lendledger undo <action-id> --as "<officer>"
  lendledger replay
  lendledger explain <action-id>
  lendledger queue
  lendledger approve <entry-id> --as "<officer>" [--item I12[,I03]] [--condition ok|parts_missing|damaged|unknown]
  lendledger reject <entry-id> --as "<officer>"
options for all commands:
  --data <dir>      state folder (default ./.state/lendledger): ledger.jsonl, decisions.jsonl, messages.jsonl, handoff.json, pending.json
  --catalog <file>  item catalog   --roster <file>  roster   (default: <data>/, then next to the input file, then the current folder)
  --backend file|github   where --apply writes the ledger (github needs GITHUB_TOKEN and LENDLEDGER_GH_REPO in the environment)
Nothing is written without --apply (ingest) — and --dry-run writes nothing at all.`;

// ---------------------------------------------------------------- state folder
interface Paths {
  dir: string;
  ledger: string;
  decisions: string;
  messages: string;
  handoff: string;
  handoffNew: string; // entries added by an ingest that is still running (or stopped half way)
  pending: string;
  catalog: string;
  roster: string;
}

/** catalog.json / roster.json: --flag, else the data folder, else next to the input file, else the current folder. */
function findWorldFile(a: Args, name: "catalog" | "roster", dir: string): string {
  const given = flag(a, name);
  if (given) return resolve(given);
  const candidates = [join(dir, `${name}.json`)];
  const input = a.pos[0] === "ingest" ? a.pos[1] : undefined;
  if (input) candidates.push(join(dirname(resolve(input)), `${name}.json`));
  candidates.push(resolve(`${name}.json`));
  return candidates.find((c) => existsSync(c)) ?? candidates[0]!;
}

function pathsOf(a: Args): Paths {
  const dir = resolve(flag(a, "data") ?? ".state/lendledger");
  return {
    dir,
    ledger: join(dir, "ledger.jsonl"),
    decisions: join(dir, "decisions.jsonl"),
    messages: join(dir, "messages.jsonl"),
    handoff: join(dir, "handoff.json"),
    handoffNew: join(dir, "handoff.new.jsonl"),
    pending: join(dir, "pending.json"),
    catalog: findWorldFile(a, "catalog", dir),
    roster: findWorldFile(a, "roster", dir),
  };
}

function readJson<T>(path: string, what: string): T {
  if (!existsSync(path)) fail(`${what} not found: ${path} (pass --catalog and --roster, or put catalog.json and roster.json in the data folder, next to the input file, or in the current folder)`);
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

const readText = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");

/** Replaces a whole file in one step: a process killed half way leaves the old file, never an empty one. */
function replaceFile(path: string, text: string): void {
  writeFileSync(path + ".tmp", text);
  renameSync(path + ".tmp", path);
}

class FileJournal implements Journal {
  constructor(private readonly path: string) {}
  load(): ActionEvent[] {
    return existsSync(this.path) ? (JSON.parse(readFileSync(this.path, "utf8")) as ActionEvent[]) : [];
  }
  save(pending: ActionEvent[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    replaceFile(this.path, JSON.stringify(pending, null, 2));
  }
}

/** handoff.json plus the entries of an ingest that did not reach its end. A half-written last line was never acted on. */
function readHandoff(paths: Paths): HandoffEntry[] {
  const entries = existsSync(paths.handoff) ? (JSON.parse(readFileSync(paths.handoff, "utf8")) as HandoffEntry[]) : [];
  const known = new Set(entries.map((e) => e.id));
  const lines = readText(paths.handoffNew).split("\n");
  for (const line of lines.slice(0, -1)) {
    if (!line) continue;
    const e = JSON.parse(line) as HandoffEntry;
    if (!known.has(e.id)) entries.push(e);
    known.add(e.id);
  }
  return entries;
}

function saveHandoff(paths: Paths, entries: HandoffEntry[]): void {
  replaceFile(paths.handoff, JSON.stringify(entries, null, 2));
  rmSync(paths.handoffNew, { force: true });
}

/** mode "dry": all state is read but kept in memory; nothing is written anywhere. mode "write": state lives in the folder. */
async function openEngine(a: Args, mode: "dry" | "write", bulk = false): Promise<{ engine: Engine; paths: Paths }> {
  const paths = pathsOf(a);
  const catalog = readJson<CatalogItem[]>(paths.catalog, "catalog");
  const roster = readJson<RosterEntry[]>(paths.roster, "roster");
  const previousRecords = readText(paths.messages).split("\n").filter(Boolean).map((l) => JSON.parse(l) as MessageRecord);
  const previousHandoff = readHandoff(paths);
  let written = previousHandoff.length;
  // An ingest only adds entries, so each one is appended as it comes and handoff.json is written once at the end;
  // rewriting the whole file per entry made long exports quadratic. Every other command writes the whole file.
  const onHandoff = (entries: HandoffEntry[]): void => {
    if (!bulk) return saveHandoff(paths, entries);
    for (const e of entries.slice(written)) appendFileSync(paths.handoffNew, JSON.stringify(e) + "\n");
    written = entries.length;
  };
  const previousDecisionsJsonl = readText(paths.decisions);

  let backend: LedgerBackend;
  if (mode === "dry") backend = new MemoryBackend(readText(paths.ledger));
  else if (flag(a, "backend") === "github") backend = GitHubBackend.fromEnv();
  else backend = new FileBackend(paths.ledger);

  if (mode === "write") {
    mkdirSync(paths.dir, { recursive: true });
    for (const [src, dst] of [[paths.catalog, join(paths.dir, "catalog.json")], [paths.roster, join(paths.dir, "roster.json")]] as const) {
      if (!existsSync(dst)) copyFileSync(src, dst); // keep the starting files with the state, so later commands see the same world
    }
  }
  const engine = await Engine.create({
    catalog, roster, backend,
    journal: mode === "write" ? new FileJournal(paths.pending) : undefined,
    dryRun: mode === "dry",
    previousRecords, previousHandoff, previousDecisionsJsonl,
    onDecision: mode === "write" ? (line) => appendFileSync(paths.decisions, line + "\n") : undefined,
    onRecord: mode === "write" ? (r) => appendFileSync(paths.messages, JSON.stringify(r) + "\n") : undefined,
    onHandoff: mode === "write" ? onHandoff : undefined,
  });
  return { engine, paths };
}

// ---------------------------------------------------------------- printing
const q = (s: string) => JSON.stringify(s);

function printDecision(d: Decision): void {
  const quotes = d.inputs.quotes.map((x) => q(x.text)).join(" ");
  const out = typeof d.output === "string" ? d.output : JSON.stringify(d.output);
  const label = d.type.padEnd(14);
  const row = d.policy_row ? `  policy_row=${d.policy_row}` : "";
  console.log(`    ${label} ${out}  [${d.kind}, confidence ${d.confidence}]${row}${quotes ? `  from ${quotes}` : ""}`);
  if (d.type !== "D2_item" && d.type !== "D1_intent" && typeof d.inputs.facts["reason"] === "string") console.log(`                   why: ${String(d.inputs.facts["reason"])}`);
}

function printResult(r: ProcessResult, i: number, n: number): void {
  const m = r.message;
  console.log(`--- message ${i}/${n}: ${m.sender ?? "(no sender)"} [${r.sender_match === "roster" ? r.sender_role : "NOT ON ROSTER"}]${m.timestamp ? " " + m.timestamp : ""}`);
  const shown = m.text.length > 160 ? m.text.slice(0, 157) + `... (${m.text.length} characters, stored whole)` : m.text;
  console.log(`    text: ${q(shown)}`);
  if (r.outcome === "duplicate") {
    console.log(`    outcome: duplicate, nothing was done`);
    console.log(`    reply draft: ${r.reply.text}`);
    return;
  }
  for (const d of r.decisions) printDecision(d);
  console.log(`    => gate ${r.d.D5_gate}  (${r.policy_row})  outcome: ${r.outcome}`);
  for (const a of r.actions) console.log(`    => action ${a.id}: ${a.summary}`);
  for (const h of r.handoff) {
    console.log(`    => hand-off ${h.id} [${h.kind}${h.kind === "info" ? ", needs no approval" : ", waits for an officer"}]: ${h.reason}`);
    for (const note of h.notes) console.log(`         - ${note}`);
  }
  if (r.reply.text) console.log(`    reply draft: ${r.reply.text}`);
}

// ---------------------------------------------------------------- commands
async function cmdIngest(a: Args): Promise<number> {
  const file = a.pos[1];
  if (!file) fail("ingest needs a file");
  const dry = a.flags.has("dry-run");
  const apply = a.flags.has("apply");
  if (dry === apply) fail("choose exactly one of --dry-run or --apply (nothing is written unless you say --apply)");
  if (!existsSync(file)) fail(`file not found: ${file}`);
  const { engine, paths } = await openEngine(a, dry ? "dry" : "write", apply);
  if (existsSync(paths.handoffNew) && apply) saveHandoff(paths, engine.queue.toJSON());
  if (apply) {
    const rec = await engine.ledger.recover();
    for (const r of rec) console.log(`recovered ${r.id}: ${r.outcome}${r.reason ? " (" + r.reason + ")" : ""}`);
  }
  const { results, skipped } = await engine.ingest(readFileSync(file, "utf8"), { defaultSender: flag(a, "sender") });
  if (existsSync(paths.handoffNew) && apply) saveHandoff(paths, engine.queue.toJSON());
  if (a.flags.has("json")) {
    console.log(JSON.stringify({ mode: dry ? "dry-run" : "apply", results: results.map((r) => ({ message: r.message, sender_match: r.sender_match, d: r.d, policy_row: r.policy_row, outcome: r.outcome, decisions: r.decisions, actions: r.actions, handoff: r.handoff, reply: r.reply })), skipped }, null, 2));
    return 0;
  }
  console.log(dry ? "DRY RUN: decisions are real, nothing is written anywhere." : `APPLY: writing to ${engine.opts.backend.name}`);
  skipped.filter((s) => s.reason.startsWith("system") || s.reason.startsWith("context")).forEach((s) => console.log(`skipped line ${s.line_no}: ${s.reason}`));
  if (results.length === 0) console.log("no member messages found (is --sender needed for a plain message?)");
  results.forEach((r, i) => printResult(r, i + 1, results.length));
  const tally = new Map<string, number>();
  for (const r of results) tally.set(r.outcome, (tally.get(r.outcome) ?? 0) + 1);
  console.log(`\nsummary: ${results.length} message(s) — ${[...tally].map(([k, v]) => `${v} ${k}`).join(", ") || "none"}; approvals waiting for an officer: ${engine.queue.approvalsWaiting()}`);
  return 0;
}

async function cmdUndo(a: Args): Promise<number> {
  const id = a.pos[1];
  const who = flag(a, "as");
  if (!id || !who) fail('undo needs <action-id> and --as "<officer>"');
  const { engine } = await openEngine(a, "write");
  for (const r of await engine.ledger.recover()) console.log(`recovered ${r.id}: ${r.outcome}`);
  const out = await engine.undo(id, who);
  if ("error" in out) {
    console.error(`refused: ${out.error}`);
    return 1;
  }
  const r = out.result;
  switch (r.status) {
    case "compensated":
      console.log(`undone: wrote compensating event ${r.event.id} for ${id}; the original event stays in the log.`);
      return 0;
    case "already_undone":
      console.log(`already undone by ${r.event.id}; nothing written.`);
      return 0;
    case "unknown_action":
      console.error(`no action ${id} in the ledger`);
      return 1;
    case "pending":
      console.error(`not done: ${r.reason}`);
      return 1;
    default:
      console.error(`refused: ${r.reason}`);
      for (const d of r.diff) console.error(`  ${d.entity}: version ${d.version_after_action} at the action, now ${d.version_now}; now ${JSON.stringify(d.now)}; undo would restore ${JSON.stringify(d.would_restore)}`);
      if (out.handoff) console.error(`  sent to the officer queue as ${out.handoff.id} with the diff`);
      return 1;
  }
}

async function cmdReplay(a: Args): Promise<number> {
  const { engine } = await openEngine(a, "dry");
  const { problems } = engine.ledger.replay();
  const verify = engine.ledger.verify();
  const snap = engine.snapshot();
  console.log(`event log: ${engine.ledger.allEvents().length} event(s); ${engine.ledger.pendingList().length} unconfirmed`);
  for (const it of snap.items) console.log(`  ${it.id.padEnd(4)} ${it.name.padEnd(26)} ${it.status.padEnd(17)} ${it.holder ?? "-"}  (version ${it.version})`);
  for (const l of snap.open_loans) console.log(`  open loan ${l.id}: ${l.item_id} held by ${l.holder}${l.due_text ? " (" + l.due_text + ")" : ""}`);
  const all = [...problems, ...verify.problems];
  if (all.length) {
    console.error("PROBLEMS:\n  " + all.join("\n  "));
    return 1;
  }
  console.log("replay ok: the state rebuilt from the log alone equals the live state, and every version chain is intact.");
  return 0;
}

async function cmdExplain(a: Args): Promise<number> {
  const id = a.pos[1];
  if (!id) fail("explain needs <action-id>");
  const { engine } = await openEngine(a, "dry");
  const ex = engine.explain(id);
  if (!ex) {
    console.error(`no action ${id} in the ledger`);
    return 1;
  }
  const e = ex.event;
  console.log(`action ${e.id} (${e.type}) at ${e.at} by ${e.actor}${e.compensates ? ` — compensates ${e.compensates}` : ""}`);
  console.log(`  what: ${e.summary}`);
  if (e.source) console.log(`  source message ${e.source.message_id}: quoted span ${q(e.source.quote)}`);
  console.log(`  idempotency key: ${e.idempotency_key}`);
  for (const ch of e.changes) console.log(`  change ${ch.entity}: v${ch.version_before} -> v${ch.version_after}\n    before ${JSON.stringify(ch.before)}\n    after  ${JSON.stringify(ch.after)}`);
  console.log("  decisions:");
  for (const d of ex.decisions) {
    printDecision(d);
    if (d.actor !== "system") console.log(`                   taken by ${d.actor}`);
  }
  for (const h of ex.handoff) console.log(`  approved through hand-off ${h.id} by ${h.resolved?.by} at ${h.resolved?.at}`);
  return 0;
}

async function cmdQueue(a: Args): Promise<number> {
  const { engine } = await openEngine(a, "dry");
  const all = engine.queue.toJSON();
  console.log(`${engine.queue.approvalsWaiting()} approval(s) waiting; ${all.filter((e) => e.kind === "info").length} info flag(s) (they need no approval)`);
  for (const h of all) {
    console.log(`- ${h.id} [${h.kind}/${h.status}] ${h.reason}  (policy ${h.policy_row})`);
    console.log(`    from ${h.source.sender} [${h.source.sender_role}]: ${q(h.source.quote)}`);
    for (const n of h.notes) console.log(`    - ${n}`);
  }
  return 0;
}

async function cmdApprove(a: Args): Promise<number> {
  const id = a.pos[1];
  const who = flag(a, "as");
  if (!id || !who) fail('approve needs <entry-id> and --as "<officer>"');
  const condition = flag(a, "condition");
  if (condition !== undefined && !["ok", "parts_missing", "damaged", "unknown"].includes(condition)) fail(`--condition must be ok, parts_missing, damaged or unknown, not "${condition}"`);
  const { engine } = await openEngine(a, "write");
  const rec = await engine.ledger.recover();
  for (const r of rec) console.log(`recovered ${r.id}: ${r.outcome}`);
  const items = flag(a, "item")?.split(",");
  const res = await engine.approve(id, who, { items, condition: condition as Condition | undefined });
  if (!res.ok) {
    console.error(`not approved: ${res.reason}`);
    return 1;
  }
  console.log(res.reply.text);
  return 0;
}

async function cmdReject(a: Args): Promise<number> {
  const id = a.pos[1];
  const who = flag(a, "as");
  if (!id || !who) fail('reject needs <entry-id> and --as "<officer>"');
  const { engine } = await openEngine(a, "write");
  const res = engine.reject(id, who);
  if (!res.ok) {
    console.error(`not rejected: ${res.reason}`);
    return 1;
  }
  console.log(`rejected ${id}; nothing was changed in the ledger.`);
  return 0;
}

async function main(): Promise<number> {
  const a = parseArgs(process.argv.slice(2));
  const cmd = a.pos[0];
  if (!cmd || a.flags.has("help")) {
    console.log(USAGE);
    return cmd ? 0 : 2;
  }
  switch (cmd) {
    case "ingest": return cmdIngest(a);
    case "undo": return cmdUndo(a);
    case "replay": return cmdReplay(a);
    case "explain": return cmdExplain(a);
    case "queue": return cmdQueue(a);
    case "approve": return cmdApprove(a);
    case "reject": return cmdReject(a);
    default:
      console.error(`unknown command: ${cmd}\n${USAGE}`);
      return 2;
  }
}

process.exitCode = await main();
