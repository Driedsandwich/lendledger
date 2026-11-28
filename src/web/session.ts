// The page's thin entrance to the engine. No DOM here: everything the page shows is computed in this file, so a test can
// run the same code the browser runs. The engine, the decisions and the gate are src/lendledger/* and src/core/* as they are.
import { MemoryBackend, type ActionEvent, type Decision, type HandoffEntry } from "../core";
import { Engine, type ProcessResult } from "../lendledger/engine";
import { messageId, parseExport } from "../lendledger/parse";
import { planBorrow, planDamage, planReturn, readItem, type PlannedChange } from "../lendledger/plan";
import { skeleton } from "../lendledger/text";
import type { CatalogItem, ChatMessage, Condition, Gate, Intent, ItemStatus, Permission, Role, RosterEntry } from "../lendledger/types";
import { cloneWorld, DEFAULT_WORLD, type World } from "./world";

// ------------------------------------------------------------------ view model types
export type BadgeGroup = "needs_review" | "applied" | "refused" | "other";
export interface Badge {
  key: string;
  label: string;
  mark: string; // a shape that carries the meaning without colour
  group: BadgeGroup;
}

export interface DecisionRow {
  code: "D1" | "D2" | "D3" | "D4" | "D5";
  label: string;
  value: string;
  kind: "rule" | "matcher" | "llm" | null; // null: the decision did not apply to this message
  confidence: number | null;
  reason: string;
  /** Catalog item this row is about, when the message named several items. */
  item: string | null;
}

export interface MessageEntry {
  n: number;
  kind: "message";
  result: ProcessResult;
  at: string; // ISO time the page processed it
}
export interface NoteEntry {
  n: number;
  kind: "note";
  at: string;
  text: string;
  handoffId: string | null;
}
export type Entry = MessageEntry | NoteEntry;

export interface ActivityLine {
  n: number;
  at: string;
  kind: "message" | "approve" | "reject" | "undo" | "world" | "reset";
  text: string;
  ids: string[];
}

export interface InventoryItem {
  id: string;
  name: string;
  status: ItemStatus;
  holder: string | null;
  note: string | null;
  reviewPending: boolean;
  version: number;
}

export interface SendResult {
  entries: MessageEntry[];
  skippedSystemLines: number;
  skippedContextLines: number;
  addedMembers: string[];
  lookalikesNotAdded: string[];
}

export type Edits = { items?: string[]; condition?: Condition };
export type Preview = { ok: true; summary: string; lines: string[] } | { ok: false; reason: string };

// ------------------------------------------------------------------ words
export const INTENT_WORD: Record<Intent, string> = { borrow_request: "Borrow request", return: "Return", damage_report: "Damage report", availability_query: "Availability question", other: "Other (no action)" };
export const COND_WORD: Record<Condition, string> = { ok: "OK", parts_missing: "Parts missing", damaged: "Damaged", unknown: "Unknown" };
export const PERM_WORD: Record<Permission, string> = { allowed: "Allowed", needs_officer: "Needs officer", denied: "Denied" };
export const GATE_WORD: Record<Gate, string> = { apply: "Apply", ask_clarifying_question: "Ask sender", escalate_to_officer: "Escalate to officer", refuse: "Refuse" };
export const GATE_MARK: Record<Gate, string> = { apply: "✓", ask_clarifying_question: "?", escalate_to_officer: "!", refuse: "✕" };
export const STATUS_WORD: Record<ItemStatus, string> = { available: "Available", on_loan: "On loan", needs_inspection: "Needs inspection", needs_repair: "Needs repair", missing: "Missing" };
export const STATUS_MARK: Record<ItemStatus, string> = { available: "✓", on_loan: "→", needs_inspection: "?", needs_repair: "!", missing: "✕" };
export const STATUS_ORDER: ItemStatus[] = ["available", "on_loan", "needs_inspection", "needs_repair", "missing"];
export const ROLE_WORD: Record<Role | "unmatched", string> = { member: "Member", officer: "Officer", guest: "Guest", unmatched: "Not on roster" };

const D1_RULE: Record<string, string> = {
  rules_disagree: "Two patterns point at different intents",
  no_rule_fired: "No intent pattern matched",
  instruction_not_chat_intent: "Text is an instruction to the system, not chat",
  oversize_text: "Message is over 4000 characters",
};
const D2_REASON: Record<string, string> = {
  no_item_named: "No catalog item is named",
  only_generic_words: "Only generic words (like \"kit\" or \"mic\") matched",
  ambiguous: "Two items match about equally",
  too_many_items: "Too many items named to act on",
  bulk_request_no_single_target: "Bulk request: no single target",
  oversize_text: "Message too long to read for items",
  skipped: "Skipped",
};

const D3_RULE: Record<string, string> = {
  partial_parts_list: "No damage or missing word, and only some listed parts are named",
  no_condition_stated: "The message does not say anything about the condition",
  damage_report_intent: "Damage report without a condition word (read as damaged)",
  every_listed_part_named: "Every listed part is named",
  all_fine_words_and_every_part_named: "\"All fine\" words and every listed part named",
  all_fine_words: "\"All fine\" words only (the sender's own claim)",
};

const ts = (v: unknown): string => (typeof v === "string" ? v : "");
const quoteText = (d: Decision): string => d.inputs.quotes[0]?.text ?? "";

// ------------------------------------------------------------------ session
export interface SessionOptions {
  now?: () => string;
}

export class Session {
  readonly engine: Engine;
  entries: Entry[] = [];
  activity: ActivityLine[] = [];
  private seq = 0;
  private constructor(engine: Engine, readonly world: World, private readonly now: () => string) {
    this.engine = engine;
  }

  static async create(world: World = DEFAULT_WORLD, opts: SessionOptions = {}): Promise<Session> {
    const w = cloneWorld(world);
    const now = opts.now ?? (() => new Date().toISOString());
    const engine = await Engine.create({ catalog: w.catalog, roster: w.roster, backend: new MemoryBackend(), now });
    return new Session(engine, w, now);
  }

  get roster(): RosterEntry[] {
    return this.world.roster;
  }
  get catalog(): CatalogItem[] {
    return this.world.catalog;
  }

  private log(kind: ActivityLine["kind"], text: string, ids: string[] = []): void {
    this.activity.push({ n: ++this.seq, at: this.now(), kind, text, ids });
  }

  noteWorld(text: string): void {
    this.log("world", text);
  }

  // ---------------------------------------------------------------- roster helpers
  rosterEntry(name: string | null): RosterEntry | null {
    return name === null ? null : (this.roster.find((r) => r.name === name) ?? null);
  }
  roleOf(name: string | null): Role | "unmatched" {
    return this.rosterEntry(name)?.role ?? "unmatched";
  }
  last4(name: string | null): string | null {
    return this.rosterEntry(name)?.phone_suffix ?? null;
  }
  firstOfficer(): RosterEntry | null {
    return this.roster.find((r) => r.role === "officer") ?? null;
  }

  // ---------------------------------------------------------------- sending messages
  /**
   * Reads `text` as a pasted WhatsApp export or as one plain message from `sender`, and processes every message in order
   * through the engine. `stamp` (YYYY-MM-DDTHH:MM) is given to a plain message so that the same line typed later is a new message;
   * null leaves it without a time, which is what the CLI does with --sender.
   */
  async send(sender: string | null, text: string, o: { stamp?: string | null; addUnknown?: boolean } = {}): Promise<SendResult> {
    const parsed = parseExport(text, { defaultSender: sender ?? undefined });
    const msgs: ChatMessage[] = parsed.messages;
    if (o.stamp && msgs.length === 1 && msgs[0]!.format === "plain") {
      msgs[0]!.timestamp = o.stamp;
      msgs[0]!.id = messageId(msgs[0]!.sender, o.stamp, msgs[0]!.text);
    }
    const addedMembers: string[] = [];
    const lookalikesNotAdded: string[] = [];
    if (o.addUnknown) {
      for (const m of msgs) {
        if (m.sender === null || this.rosterEntry(m.sender) || addedMembers.includes(m.sender) || lookalikesNotAdded.includes(m.sender)) continue;
        const sk = skeleton(m.sender);
        if (this.roster.some((r) => skeleton(r.name) === sk)) lookalikesNotAdded.push(m.sender);
        else {
          this.roster.push({ name: m.sender, role: "member" });
          addedMembers.push(m.sender);
        }
      }
    }
    if (addedMembers.length) this.log("world", `Added to the roster as members: ${addedMembers.join(", ")}`);
    const entries: MessageEntry[] = [];
    for (const m of msgs) {
      const result = await this.engine.processMessage(m);
      const entry: MessageEntry = { n: ++this.seq, kind: "message", result, at: this.now() };
      this.entries.push(entry);
      entries.push(entry);
      const ids = [...result.actions.map((a) => a.id), ...result.handoff.map((h) => h.id)];
      const shown = m.text.length > 70 ? m.text.slice(0, 67) + "..." : m.text;
      this.log("message", `${m.sender ?? "(no sender)"}: "${shown.replace(/\s+/g, " ")}" -> ${result.outcome}${result.policy_row ? ` (${result.policy_row})` : ""}`, ids);
    }
    return { entries, skippedSystemLines: parsed.skipped.filter((s) => s.reason.startsWith("system")).length, skippedContextLines: parsed.skipped.filter((s) => s.reason.startsWith("context")).length, addedMembers, lookalikesNotAdded };
  }

  // ---------------------------------------------------------------- officer actions
  /** What Approve would write, from the same planners approve() uses, without writing. */
  preview(handoffId: string, edits: Edits = {}): Preview {
    const entry = this.engine.queue.get(handoffId);
    if (!entry || entry.kind !== "approval") return { ok: false, reason: "no approval entry" };
    if (entry.status !== "pending") return { ok: false, reason: `already ${entry.status}` };
    const proposal = entry.proposal as unknown as { sender: string | null; timestamp: string | null; units?: { item_id: string | null; plan_kind: "borrow" | "return" | "damage" | null; condition: Condition | null; quote: string; due_text: string | null }[] } | null;
    if (!proposal || !proposal.units || proposal.units.every((u) => !u.plan_kind)) return { ok: false, reason: "this entry proposes no change" };
    let units = proposal.units;
    if (edits.items) {
      const kind = units[0]!.plan_kind;
      units = edits.items.map((id) => ({ ...units[0]!, item_id: id, plan_kind: kind }));
    }
    const lines: string[] = [];
    const summaries: string[] = [];
    for (const u of units) {
      if (!u.item_id) return { ok: false, reason: "the item is not decided yet: use Edit to pick the item" };
      const condition = edits.condition ?? u.condition ?? "unknown";
      let planned: PlannedChange;
      try {
        const at = proposal.timestamp ?? this.now();
        if (u.plan_kind === "borrow") planned = planBorrow(this.engine.ledger, u.item_id, proposal.sender ?? "unknown", u.quote, at, u.due_text);
        else if (u.plan_kind === "return") planned = planReturn(this.engine.ledger, u.item_id, condition, u.quote, at);
        else planned = planDamage(this.engine.ledger, u.item_id, condition, u.quote);
      } catch (err) {
        return { ok: false, reason: `cannot be applied that way: ${err instanceof Error ? err.message : String(err)}` };
      }
      const before = readItem(this.engine.ledger, u.item_id).data;
      const itemChange = planned.changes.find((c) => c.entity === `item:${u.item_id}`);
      const after = (itemChange?.after ?? null) as unknown as { status: ItemStatus; holder: string | null } | null;
      const name = this.catalog.find((c) => c.id === u.item_id)?.name ?? u.item_id;
      summaries.push(planned.summary);
      if (after) lines.push(`${u.item_id} ${name}: ${STATUS_WORD[before.status]} → ${STATUS_WORD[after.status]}${after.holder ? ` (holder ${after.holder})` : before.holder ? " (holder cleared)" : ""}`);
      if (planned.changes.some((c) => c.entity.startsWith("loan:"))) lines.push(u.plan_kind === "borrow" ? "a new loan is opened" : "the open loan is closed");
    }
    return { ok: true, summary: summaries.join("; "), lines };
  }

  async approve(handoffId: string, officerName: string, edits: Edits = {}): ReturnType<Engine["approve"]> {
    const res = await this.engine.approve(handoffId, officerName, edits);
    this.log("approve", res.ok ? `${officerName} approved ${handoffId}: ${res.events.map((e) => e.summary).join("; ")}` : `${officerName} tried to approve ${handoffId}: ${res.reason}`, res.ok ? [handoffId, ...res.events.map((e) => e.id)] : [handoffId]);
    return res;
  }

  reject(handoffId: string, officerName: string): ReturnType<Engine["reject"]> {
    const res = this.engine.reject(handoffId, officerName);
    this.log("reject", res.ok ? `${officerName} rejected ${handoffId}; ledger unchanged` : `${officerName} tried to reject ${handoffId}: ${res.reason}`, [handoffId]);
    return res;
  }

  /** Undoes every action of one card (last first). Returns plain-English lines for the page. */
  async undo(actionIds: string[], officerName: string): Promise<{ ok: boolean; lines: string[] }> {
    const lines: string[] = [];
    let ok = true;
    for (const id of [...actionIds].reverse()) {
      const out = await this.engine.undo(id, officerName);
      if ("error" in out) {
        ok = false;
        lines.push(out.error);
        this.log("undo", `${officerName} tried to undo ${id}: ${out.error}`, [id]);
        continue;
      }
      const r = out.result;
      if (r.status === "compensated") {
        lines.push(`Undone: wrote compensating event ${r.event.id}; the original stays in the log.`);
        this.log("undo", `${officerName} undid ${id} with ${r.event.id}`, [id, r.event.id]);
      } else if (r.status === "already_undone") {
        lines.push(`Already undone by ${r.event.id}.`);
      } else if (r.status === "refused") {
        ok = false;
        const why = r.diff.length ? `${r.reason}: ${r.diff.map((d) => `${d.entity} is now at version ${d.version_now} (was ${d.version_after_action} after this action)`).join("; ")}` : r.reason;
        lines.push(`Undo refused: ${why}.${out.handoff ? " Sent to the officer queue." : ""}`);
        this.log("undo", `${officerName} tried to undo ${id}: refused (${r.reason})`, [id, ...(out.handoff ? [out.handoff.id] : [])]);
        if (out.handoff) this.entries.push({ n: ++this.seq, kind: "note", at: this.now(), text: `Undo of ${id} was refused because the item changed afterwards. The ledger was left as it is.`, handoffId: out.handoff.id });
      } else {
        ok = false;
        lines.push(`Not undone: ${"reason" in r ? r.reason : r.status}`);
      }
    }
    return { ok, lines };
  }

  // ---------------------------------------------------------------- live state read by the page
  handoffOf(e: MessageEntry): HandoffEntry | null {
    const first = e.result.handoff[0];
    return first ? (this.engine.queue.get(first.id) ?? first) : null;
  }

  /** Action ids of this card that already have a compensating event. */
  undoneActionIds(e: MessageEntry): string[] {
    const events = this.engine.ledger.allEvents();
    return e.result.actions.filter((a) => events.some((ev) => ev.compensates === a.id)).map((a) => a.id);
  }

  /** Which of these action ids already have a compensating event. */
  compensated(ids: string[]): string[] {
    const events = this.engine.ledger.allEvents();
    return ids.filter((a) => events.some((ev) => ev.compensates === a));
  }

  approvedActionIds(e: MessageEntry): string[] {
    return this.handoffOf(e)?.resolved?.action_ids ?? [];
  }

  badge(e: MessageEntry): Badge {
    const r = e.result;
    switch (r.outcome) {
      case "duplicate":
        return { key: "duplicate", label: "Duplicate", mark: "=", group: "other" };
      case "escalated": {
        const h = this.handoffOf(e);
        if (h?.status === "approved") {
          const acts = this.approvedActionIds(e);
          const events = this.engine.ledger.allEvents();
          if (acts.length && acts.every((a) => events.some((ev) => ev.compensates === a))) return { key: "undone", label: "Approved, then undone", mark: "↶", group: "other" };
          return { key: "approved", label: "Approved", mark: "✓", group: "applied" };
        }
        if (h?.status === "rejected") return { key: "rejected", label: "Rejected", mark: "✕", group: "other" };
        return { key: "needs_review", label: "Needs review", mark: "!", group: "needs_review" };
      }
      case "applied": {
        const undone = this.undoneActionIds(e);
        if (undone.length > 0 && undone.length === r.actions.length) return { key: "undone", label: "Undone", mark: "↶", group: "other" };
        return { key: "applied", label: "Applied", mark: "✓", group: "applied" };
      }
      case "refused":
        return { key: "refused", label: "Refused", mark: "✕", group: "refused" };
      case "asked":
        return { key: "asked", label: "Asked sender", mark: "?", group: "other" };
      case "answered":
        return { key: "answered", label: "Answered", mark: "i", group: "other" };
      case "noop":
        return { key: "noop", label: "No ledger change", mark: "–", group: "other" };
      case "conflict":
        return { key: "conflict", label: "Not recorded", mark: "✕", group: "other" };
      case "pending":
        return { key: "pending", label: "Write unconfirmed", mark: "!", group: "other" };
    }
  }

  /** One line that says what happened to the ledger because of this message. */
  ledgerLine(e: MessageEntry): string {
    const r = e.result;
    const h = this.handoffOf(e);
    switch (r.outcome) {
      case "applied":
        return this.undoneActionIds(e).length ? `Ledger updated, then undone: ${r.actions.map((a) => a.summary).join("; ")}` : `Ledger updated: ${r.actions.map((a) => a.summary).join("; ")}`;
      case "escalated":
        if (h?.status === "approved") return `Officer ${h.resolved?.by ?? ""} approved. Ledger updated: ${this.approvedActionIds(e).map((id) => this.engine.ledger.findEvent(id)?.summary ?? id).join("; ")}`;
        if (h?.status === "rejected") return `Officer ${h.resolved?.by ?? ""} rejected. Ledger unchanged.`;
        return "Escalated to the officer. Ledger unchanged so far.";
      case "refused":
        return "Refused. Ledger unchanged. The officer sees an info note that needs no approval.";
      case "asked":
        return "Sender was asked a question. Ledger unchanged.";
      case "answered":
        return "Answered from the ledger. Nothing written.";
      case "noop":
        return "No borrow, return or damage report was found in this message. Nothing written.";
      case "duplicate":
        return "Already handled earlier. Nothing new was done.";
      case "conflict":
        return "Nothing was recorded (conflict with the ledger).";
      case "pending":
        return "The write is not confirmed; nothing is claimed.";
    }
  }

  // ---------------------------------------------------------------- decisions table
  /** The five typed decisions of one message, D1 to D5 in order (per item when several are named). */
  rows(e: MessageEntry): DecisionRow[] {
    const ds = e.result.decisions;
    if (ds.length === 0) return [];
    const itemName = (id: string | null) => (id ? `${id} ${this.catalog.find((c) => c.id === id)?.name ?? ""}`.trim() : "No item");
    const rows: DecisionRow[] = [];
    const d1 = ds.find((d) => d.type === "D1_intent");
    if (d1) {
      const rule = ts(d1.inputs.facts["rule"]);
      const q = quoteText(d1);
      let reason: string;
      if (d1.kind === "llm") reason = "A model broke a tie between the rules' answers (confidence is capped by the product)";
      else if (D1_RULE[rule]) {
        const dis = d1.inputs.facts["disagree"];
        reason = D1_RULE[rule]! + (rule === "rules_disagree" && Array.isArray(dis) ? `: ${dis.map((x) => INTENT_WORD[x as Intent] ?? String(x)).join(" / ")}` : q && rule !== "no_rule_fired" ? ` ("${q}")` : "");
      } else reason = q ? `Says "${q}"${rule === "single_intent_after_precedence" ? " (precedence removed another reading)" : ""}` : rule;
      rows.push({ code: "D1", label: "Intent", value: INTENT_WORD[d1.output as Intent] ?? String(d1.output), kind: d1.kind, confidence: d1.confidence, reason, item: null });
    }
    // per item: D2, optional D3, D4, D5
    let cur: string | null = null;
    let sawD3 = false;
    const units: { d2?: Decision; d3?: Decision; d4?: Decision; d5?: Decision }[] = [];
    for (const d of ds) {
      if (d.type === "D2_item") units.push({ d2: d });
      else if (d.type === "D3_condition") units[units.length - 1]!.d3 = d;
      else if (d.type === "D4_permission") units[units.length - 1]!.d4 = d;
      else if (d.type === "D5_gate") units[units.length - 1]!.d5 = d;
    }
    const multi = units.length > 1;
    for (const u of units) {
      cur = null;
      if (u.d2) {
        const out = u.d2.output as { item_id: string | null; reason?: string; score?: number; margin?: number };
        cur = out.item_id;
        const phrase = ts(u.d2.inputs.facts["matched_phrase"]);
        const reason = out.item_id ? `Matched "${phrase || quoteText(u.d2)}" in the catalog (score ${out.score}, margin ${out.margin})` : `${D2_REASON[ts(out.reason === "skipped" ? u.d2.inputs.facts["reason"] : out.reason)] ?? ts(out.reason)}${u.d2.confidence === 0 ? " (margin 0)" : ""}`;
        rows.push({ code: "D2", label: "Item", value: itemName(out.item_id), kind: u.d2.kind, confidence: u.d2.confidence, reason, item: multi ? cur : null });
      }
      if (u.d3) {
        sawD3 = true;
        const q = quoteText(u.d3);
        const parts = u.d3.inputs.facts["affected_parts"];
        const partsText = Array.isArray(parts) && parts.length ? `; part: ${parts.join(" or ")}` : "";
        rows.push({ code: "D3", label: "Condition", value: COND_WORD[u.d3.output as Condition] ?? String(u.d3.output), kind: u.d3.kind, confidence: u.d3.confidence, reason: (q ? `"${q}"` : (D3_RULE[ts(u.d3.inputs.facts["rule"])] ?? ts(u.d3.inputs.facts["rule"]).replace(/_/g, " "))) + partsText, item: multi ? cur : null });
      }
      if (u.d4) {
        rows.push({ code: "D4", label: "Permission", value: PERM_WORD[u.d4.output as Permission] ?? String(u.d4.output), kind: u.d4.kind, confidence: u.d4.confidence, reason: ts(u.d4.inputs.facts["reason"]), item: multi ? cur : null });
      }
      if (u.d5) {
        const gate = u.d5.output as Gate;
        rows.push({ code: "D5", label: "Gate", value: `${GATE_MARK[gate]} ${GATE_WORD[gate]}`, kind: u.d5.kind, confidence: u.d5.confidence, reason: `${ts(u.d5.inputs.facts["row"])} [${u.d5.policy_row}]`, item: multi ? cur : null });
      }
    }
    if (!sawD3) {
      const at = rows.findIndex((r) => r.code === "D4");
      rows.splice(at < 0 ? rows.length : at, 0, { code: "D3", label: "Condition", value: "n/a", kind: null, confidence: null, reason: "Only a return or a damage report has a condition", item: null });
    }
    return rows;
  }

  // ---------------------------------------------------------------- counts, inventory
  approvalsWaiting(): number {
    return this.engine.queue.approvalsWaiting();
  }

  groupCounts(): Record<BadgeGroup | "all", number> {
    const c = { all: 0, needs_review: 0, applied: 0, refused: 0, other: 0 };
    for (const e of this.entries) {
      if (e.kind !== "message") continue;
      c.all++;
      c[this.badge(e).group]++;
    }
    return c;
  }

  inventory(): InventoryItem[] {
    const pendingByItem = new Map<string, string>();
    for (const h of this.engine.queue.list({ kind: "approval", status: "pending" })) {
      const units = (h.proposal as unknown as { units?: { item_id: string | null }[] } | null)?.units ?? [];
      for (const u of units) if (u.item_id) pendingByItem.set(u.item_id, h.reason);
    }
    return this.engine.snapshot().items.map((i) => ({
      id: i.id,
      name: i.name,
      status: i.status,
      holder: i.holder,
      note: i.condition_notes,
      reviewPending: pendingByItem.has(i.id),
      version: i.version,
    }));
  }

  lastUpdated(): string | null {
    const ev = this.engine.ledger.allEvents();
    return ev.length ? (ev[ev.length - 1]!.at as string) : null;
  }

  ledgerEvents(): readonly ActionEvent[] {
    return this.engine.ledger.allEvents();
  }

  /** Everything the page knows, for the Export button. */
  exportData(): Record<string, unknown> {
    return {
      exported_at: this.now(),
      note: "Exported from the Gear Ledger demo page. This is the in-browser ledger; nothing here was written to GitHub.",
      roster: this.roster,
      catalog: this.catalog,
      items: this.engine.snapshot().items,
      open_loans: this.engine.snapshot().open_loans,
      ledger_events: this.engine.ledger.allEvents(),
      decisions: this.engine.decisions.all(),
      handoff: this.engine.queue.toJSON(),
      messages: this.engine.records,
      activity: this.activity,
    };
  }
}

/** Local time as YYYY-MM-DDTHH:MM, the form the export reader uses. */
export function localStamp(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
