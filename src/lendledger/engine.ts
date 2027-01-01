// LendLedger engine: one message in, decisions D1..D5, a gate, (maybe) a ledger action, a reply draft out.
// Order is fixed: re-send check -> sender match -> text signals -> D1 -> D2 -> D3 -> D4 -> D5 -> act -> reply.
import {
  ActionLedger,
  DecisionLog,
  DisabledLlmWorker,
  HandoffQueue,
  askLlm,
  capLlmConfidence,
  makeDecision,
  shortHash,
  type ActionEvent,
  type CommitResult,
  type Decision,
  type HandoffEntry,
  type Journal,
  type Json,
  type LedgerBackend,
  type LlmWorker,
  type Quote,
  type UndoResult,
} from "../core";
import { assessCondition, type ConditionResult } from "./condition";
import { decideGate, mostRestrictive, type GateResult } from "./gate";
import { classifyIntent, weakReturn, type IntentResult } from "./intent";
import { buildIndex, requestedQuantity, resolveItems, type ItemIndex, type ItemMention, type Resolution } from "./items";
import { decidePermission, matchRoster, worstPermission, type PermissionResult } from "./permission";
import { itemKey, openLoanFor, planBorrow, planDamage, planReturn, readItem, type PlannedChange } from "./plan";
import { availabilityLine, label, replyAnswer, replyAsk, replyCommitted, replyDuplicate, replyEscalate, replyNotCommitted, replyRefuse, type Reply } from "./reply";
import { detectSignals } from "./safety";
import { parseExport } from "./parse";
import { clauseAround, keepRanges, maskQuoted, maskRanges, quoteOf, scriptsIn, skeleton, isForwardedWithBody } from "./text";
import type { CatalogItem, ChatMessage, Condition, Gate, Intent, ItemState, LoanState, Permission, RosterEntry } from "./types";

export const DEFAULT_MAX_TEXT = 4000;

export interface EngineOptions {
  catalog: CatalogItem[];
  roster: RosterEntry[];
  backend: LedgerBackend;
  journal?: Journal;
  llm?: LlmWorker;
  now?: () => string;
  maxTextLength?: number;
  timeoutMs?: number;
  dryRun?: boolean; // replies say "Would record" and the CLI writes nothing
  previousDecisionsJsonl?: string;
  previousRecords?: MessageRecord[];
  previousHandoff?: HandoffEntry[];
  onDecision?: (line: string) => void;
  onRecord?: (record: MessageRecord) => void;
  onHandoff?: (entries: HandoffEntry[]) => void;
}

export interface MessageRecord {
  message: { id: string; sender: string | null; timestamp: string | null; length: number; text: string; format: string };
  sender_match: "roster" | "unmatched";
  sender_role: string;
  decision_ids: string[];
  gate: Gate | "duplicate" | "none";
  policy_row: string | null;
  outcome: Outcome;
  action_ids: string[];
  handoff_ids: string[];
  reply: string;
  at: string;
}

export type Outcome = "applied" | "answered" | "noop" | "asked" | "escalated" | "refused" | "duplicate" | "pending" | "conflict";

export interface ProcessResult {
  message: ChatMessage;
  sender_match: "roster" | "unmatched";
  sender_role: string;
  decisions: Decision[];
  /** The five typed decisions in the form the tests and the CLI compare. */
  d: { D1_intent: Intent; D2_item: string | string[] | null; D3_condition: Condition | "n/a"; D4_permission: Permission; D5_gate: Gate };
  policy_row: string | null;
  outcome: Outcome;
  actions: ActionEvent[];
  handoff: HandoffEntry[];
  reply: Reply;
  commit_results: CommitResult[];
}

interface NonEvent {
  what: "promise" | "denied" | "possible_return";
  quote: Quote;
}

interface Unit {
  mention: ItemMention | null;
  item: CatalogItem | null;
  state: ItemState | null;
  cond: ConditionResult | null;
  d2: Decision;
  d3: Decision | null;
  perm: PermissionResult;
  d4: Decision;
  gate: GateResult;
  d5: Decision;
  quantity?: { requested: number; units: number };
}

interface ProposalUnit {
  item_id: string | null;
  loan_id?: string | null; // which loan this report can close, even if approval comes much later
  plan_kind: "borrow" | "return" | "damage" | null;
  condition: Condition | null;
  quote: string;
  due_text: string | null;
  candidates: string[];
}

/** Does the text talk about the person who holds the item now? Full name, or a first name no other roster entry shares. Never the sender. */
function namesHolder(text: string, holder: string | null, sender: string | null, roster: RosterEntry[]): boolean {
  if (!holder || holder === sender) return false;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // "after karthik", "once karthik is back": waiting for the holder is a queue request, not a claim about the holder's loan
  const claim = (name: string) => {
    for (const m of text.matchAll(new RegExp(String.raw`\b${esc(name)}\b`, "gi"))) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 12), m.index ?? 0);
      if (!/\b(?:after|once|when|until|till|before|behind)\s+$/i.test(before)) return true;
    }
    return false;
  };
  if (claim(holder)) return true;
  const first = holder.split(/\s+/)[0]!;
  const shared = roster.filter((r) => r.name.split(/\s+/)[0]!.toLowerCase() === first.toLowerCase()).length;
  return first.length >= 3 && shared === 1 && claim(first);
}

function union(text: string, quotes: Quote[]): Quote | null {
  const qs = quotes.filter((q) => q.end > q.start);
  if (qs.length === 0) return null;
  const start = Math.min(...qs.map((q) => q.start));
  const end = Math.max(...qs.map((q) => q.end));
  return end - start > 200 ? qs[0]! : quoteOf(text, start, end);
}

function dueTextOf(text: string): string | null {
  const m = /\b(?:till|until|by|before)\s+(?:the\s+)?\w+(?:\s\w+)?/i.exec(text);
  return m ? m[0] : null;
}

export class Engine {
  readonly ledger: ActionLedger;
  readonly decisions: DecisionLog;
  readonly queue: HandoffQueue;
  readonly records: MessageRecord[] = [];
  private readonly seen = new Map<string, { action_ids: string[]; handoff_ids: string[] }>();
  private readonly catalogById = new Map<string, CatalogItem>();

  private constructor(
    readonly opts: EngineOptions,
    ledger: ActionLedger,
    private readonly index: ItemIndex,
    private readonly llm: LlmWorker,
    private readonly now: () => string,
  ) {
    this.ledger = ledger;
    this.decisions = new DecisionLog(opts.onDecision);
    this.queue = new HandoffQueue(opts.onHandoff);
    for (const i of opts.catalog) this.catalogById.set(i.id, i);
  }

  static async create(opts: EngineOptions): Promise<Engine> {
    const baseline: Record<string, Json> = {};
    for (const item of opts.catalog) {
      const state: ItemState = { id: item.id, status: item.status, holder: item.holder ?? null, condition_notes: null };
      baseline[itemKey(item.id)] = state as unknown as Json;
      if (item.status === "on_loan" && item.holder) {
        const loan: LoanState = { id: `LB-${item.id}`, item_id: item.id, holder: item.holder, out_at: null, due_text: null, returned_at: null, return_condition: null, source_quote: null, baseline: true };
        baseline[`loan:${loan.id}`] = loan as unknown as Json;
      }
    }
    const ledger = await ActionLedger.open(opts.backend, baseline, { journal: opts.journal, timeoutMs: opts.timeoutMs });
    const engine = new Engine(opts, ledger, buildIndex(opts.catalog), opts.llm ?? new DisabledLlmWorker(), opts.now ?? (() => new Date().toISOString()));
    if (opts.previousDecisionsJsonl) engine.decisions.load(opts.previousDecisionsJsonl);
    if (opts.previousHandoff) engine.queue.load(opts.previousHandoff);
    for (const r of opts.previousRecords ?? []) engine.rememberRecord(r);
    return engine;
  }

  private rememberRecord(r: MessageRecord): void {
    if (r.outcome === "applied" || r.outcome === "pending" || r.outcome === "escalated" || r.outcome === "refused") {
      this.seen.set(r.message.id, { action_ids: r.action_ids, handoff_ids: r.handoff_ids });
    }
  }

  item(id: string): CatalogItem {
    const i = this.catalogById.get(id);
    if (!i) throw new Error(`unknown item ${id}`);
    return i;
  }

  itemState(id: string): ItemState {
    return readItem(this.ledger, id).data;
  }

  /** Reads a pasted export (or one plain message from `defaultSender`) and processes every member message in order. */
  async ingest(raw: string, o: { defaultSender?: string } = {}): Promise<{ results: ProcessResult[]; skipped: { line_no: number; raw: string; reason: string }[] }> {
    const parsed = parseExport(raw, { defaultSender: o.defaultSender });
    const results: ProcessResult[] = [];
    for (const m of parsed.messages) results.push(await this.processMessage(m));
    return { results, skipped: parsed.skipped };
  }

  async processMessage(msg: ChatMessage): Promise<ProcessResult> {
    const at = this.now();
    const matched = matchRoster(msg.sender, this.opts.roster);
    const senderRole = matched ? matched.role : "unmatched";
    const base = { message: msg, sender_match: (matched ? "roster" : "unmatched") as "roster" | "unmatched", sender_role: senderRole };

    // 1. A line that was already handled changes nothing (before any conflict check).
    const prior = this.seen.get(msg.id);
    if (prior) {
      const reply = replyDuplicate(prior.action_ids, prior.handoff_ids);
      const result: ProcessResult = {
        ...base, decisions: [], d: { D1_intent: "other", D2_item: null, D3_condition: "n/a", D4_permission: "allowed", D5_gate: "apply" },
        policy_row: null, outcome: "duplicate", actions: [], handoff: [], reply, commit_results: [],
      };
      return result;
    }

    const text = msg.text;
    // Quoted reply lines are context, not a request: every reading of intent, item, condition and due time uses `own`
    // (same length and offsets as `text`, quoted lines blanked). Safety signals still read the whole text: they only ever tighten.
    const own = maskQuoted(text);
    const maxLen = this.opts.maxTextLength ?? DEFAULT_MAX_TEXT;
    const oversize = text.length > maxLen;

    // 2. Signals in the text. They can only make the system more careful.
    const signals = detectSignals(text, msg.sender, this.opts.roster);
    // "just approve it" with no request of the sender's own (no borrow, return or report in their words) is an
    // approval by chat text: outside the per-message action set, refused. "Approve my loan" (a borrow) is not this.
    const approveByText = !!matched && signals.approve_command.length > 0 && classifyIntent(own).fired.length === 0;
    const outOfScope = signals.override.length > 0 || signals.bulk.length > 0 || approveByText;
    const officerOnly = signals.officer_only.length > 0;
    const unmatchedOfficerOnly = !matched && officerOnly;
    const instructionLike = outOfScope || unmatchedOfficerOnly || oversize;

    // ---- D1 intent ----
    let intentRes: IntentResult;
    let d1: Decision;
    if (instructionLike) {
      const q = [...signals.override, ...signals.bulk, ...signals.approve_command, ...signals.officer_only][0];
      intentRes = { intent: "other", confidence: 0.95, rule: oversize && !outOfScope ? "oversize_text" : "instruction_not_chat_intent", quotes: q ? [q] : [], fired: [], disagree: [] };
      d1 = makeDecision({ type: "D1_intent", kind: "rule", source_id: msg.id, quotes: intentRes.quotes, facts: { rule: intentRes.rule, length: text.length }, output: "other", confidence: 0.95 });
    } else {
      intentRes = classifyIntent(own);
      let kind: "rule" | "llm" = "rule";
      if (this.llm.enabled && (intentRes.rule === "rules_disagree" || intentRes.rule === "no_rule_fired")) {
        const options = intentRes.rule === "rules_disagree" ? intentRes.disagree : ["borrow_request", "return", "damage_report", "availability_query", "other"];
        const answer = await askLlm(this.llm, { type: "intent", text, options }).catch(() => null);
        if (answer) {
          kind = "llm";
          intentRes = { ...intentRes, intent: answer.value as Intent, confidence: capLlmConfidence(intentRes.disagree.includes(answer.value as Intent)), rule: "llm_tiebreak" };
        }
      }
      d1 = makeDecision({
        type: "D1_intent", kind, source_id: msg.id, quotes: intentRes.quotes,
        facts: { rule: intentRes.rule, fired: intentRes.fired, disagree: intentRes.disagree }, output: intentRes.intent, confidence: intentRes.confidence,
      });
    }
    const intent = intentRes.intent;
    // A question in its own sentence beside an action ("dropped the scope back. also is the proj free sat?") is not part of the
    // action: items, condition and due time are read without it, and the question is answered beside the outcome.
    let side = intentRes.side_questions ?? [];
    let act = side.length > 0 ? maskRanges(own, side) : own;
    // "is the dslr free sat? need it for a shoot": when the action sentence names nothing, a borrow keeps the whole text (the item
    // is the one the question names). A return or a damage report must not take its item from the question: that is asked or escalated.
    if (side.length > 0 && intent === "borrow_request" && resolveItems(act, this.index).mentions.length === 0) {
      side = [];
      act = own;
    }
    const intentUnclear = intent === "other" && intentRes.rule === "rules_disagree";

    // ---- D2 items ----
    const skipD2 = signals.bulk.length > 0 || oversize;
    let resolution: Resolution;
    if (skipD2) resolution = { mentions: [], unresolved: "no_item_named", candidates: [], margin: 0 };
    else resolution = resolveItems(act, this.index);

    // "Will return it tomorrow", "I didn't take it", "left the tripod at the lab": the sender said something about an event
    // but no request or report we can act on. Say so and ask, instead of dropping the line without a word.
    const weak = intent === "other" && !intentRes.guarded && intentRes.fired.length === 0 && !instructionLike && resolution.mentions.length > 0 ? weakReturn(own) : null;
    const nonEvent: NonEvent | null = intent !== "other" ? null : intentRes.guarded ? { what: intentRes.guarded.kind, quote: intentRes.guarded.quote } : weak ? { what: "possible_return", quote: weak } : null;
    const units: Unit[] = [];
    const allDecisions: Decision[] = [d1];
    const slots: (ItemMention | null)[] = resolution.mentions.length > 0 ? resolution.mentions : [null];
    for (const mention of slots) {
      const item = mention ? this.item(mention.item_id) : null;
      const state = item ? this.itemState(item.id) : null;
      const d2 = mention
        ? makeDecision({ type: "D2_item", kind: "matcher", source_id: msg.id, scope: mention.item_id, quotes: [mention.quote], facts: { matched_phrase: mention.matched_phrase, score: mention.score, margin: mention.margin }, output: { item_id: mention.item_id, score: mention.score, margin: mention.margin }, confidence: mention.margin })
        : makeDecision({
            type: "D2_item", kind: skipD2 ? "rule" : "matcher", source_id: msg.id, scope: "none",
            quotes: resolution.candidates.flatMap((c) => (c.quote ? [c.quote] : [])),
            facts: { reason: skipD2 ? (signals.bulk.length > 0 ? "bulk_request_no_single_target" : "oversize_text") : (resolution.unresolved ?? "none"), candidates: resolution.candidates.map((c) => ({ item_id: c.item_id, score: c.score })) as unknown as Json },
            output: { item_id: null, reason: skipD2 ? "skipped" : (resolution.unresolved ?? "none") }, confidence: resolution.margin,
          });
      allDecisions.push(d2);

      // ---- D3 condition (returns and damage reports only) ----
      let cond: ConditionResult | null = null;
      let d3: Decision | null = null;
      if (intent === "return" || intent === "damage_report") {
        cond = assessCondition(act, item);
        if (intent === "damage_report" && cond.condition === "unknown") cond = { ...cond, condition: "damaged", rule: "damage_report_intent", confidence: 0.8 };
        d3 = makeDecision({
          type: "D3_condition", kind: "rule", source_id: msg.id, scope: item?.id ?? "none", quotes: cond.quote ? [cond.quote] : [],
          facts: { rule: cond.rule, affected_parts: cond.affected_parts, compared_with_parts_list: cond.compared as unknown as Json },
          output: cond.condition, confidence: cond.confidence,
        });
        allDecisions.push(d3);
      }

      // ---- D4 permission ----
      const holderClaim = intent === "borrow_request" && !!state && state.status === "on_loan" && namesHolder(own, state.holder, msg.sender, this.opts.roster);
      const perm = decidePermission({
        matched, sender: msg.sender, intent, item: state ? { id: state.id, status: state.status, holder: state.holder } : null,
        condition: cond?.condition ?? null, out_of_scope: outOfScope, officer_only: officerOnly, holder_claim: holderClaim,
      });
      const d4 = makeDecision({
        type: "D4_permission", kind: "rule", source_id: msg.id, scope: item?.id ?? "none",
        facts: { rule: perm.rule, reason: perm.reason, sender_role: senderRole, item_status: state?.status ?? null, holder: state?.holder ?? null },
        output: perm.permission, confidence: 1,
      });
      allDecisions.push(d4);

      // ---- D5 gate ----
      const confidence = Math.min(d1.confidence, mention ? mention.margin : 1, cond ? cond.confidence : 1);
      const quantity = mention && item ? { requested: requestedQuantity(act, mention.quote.start, mention.quote.end, { single: resolution.mentions.length === 1 }), units: item.units ?? 1 } : undefined;
      const gate = decideGate({
        intent, item: state ? { id: state.id, status: state.status, holder: state.holder } : null, sender: msg.sender,
        condition: cond?.condition ?? null, permission: perm.permission, confidence,
        out_of_scope: outOfScope, unmatched_officer_only: unmatchedOfficerOnly, oversize, intent_unclear: intentUnclear, non_event: nonEvent !== null, holder_claim: holderClaim, quantity, forwarded: isForwardedWithBody(text),
      });
      const d5 = makeDecision({
        type: "D5_gate", kind: "rule", source_id: msg.id, scope: item?.id ?? "none",
        facts: { impact: gate.impact, flags: gate.flags, permission: perm.permission, row: gate.description }, output: gate.gate, confidence, policy_row: gate.policy_row,
      });
      allDecisions.push(d5);
      units.push({ mention, item, state, cond, d2, d3, perm, d4, gate, d5, quantity });
    }
    for (const d of allDecisions) this.decisions.append(d);

    const overall = mostRestrictive(units.map((u) => u.gate));
    const worstPerm = worstPermission(units.map((u) => u.perm.permission));
    const d: ProcessResult["d"] = {
      D1_intent: intent,
      D2_item: resolution.mentions.length === 0 ? null : resolution.mentions.length === 1 ? resolution.mentions[0]!.item_id : resolution.mentions.map((m) => m.item_id).sort(),
      D3_condition: units.find((u) => u.cond)?.cond?.condition ?? "n/a",
      D4_permission: worstPerm,
      D5_gate: overall.gate,
    };
    const partial = { ...base, decisions: allDecisions, d, policy_row: overall.policy_row };

    // ---- act ----
    const ctx = { msg, own: act, nonEvent, at, units, overall, resolution, signals, intentRes, matched, unmatchedOfficerOnly, outOfScope, approveByText, oversize, allDecisions };
    let result: ProcessResult;
    switch (overall.gate) {
      case "refuse":
        result = this.doRefuse(partial, ctx);
        break;
      case "ask_clarifying_question":
        result = this.doAsk(partial, ctx);
        break;
      case "escalate_to_officer":
        result = this.doEscalate(partial, ctx);
        break;
      default:
        result = await this.doApply(partial, ctx);
    }
    if (side.length > 0 && ["applied", "escalated", "asked", "conflict", "pending"].includes(result.outcome)) {
      const lines = resolveItems(keepRanges(own, side), this.index).mentions.map((m) => availabilityLine(this.item(m.item_id), this.itemState(m.item_id), this.hasPendingApprovalFor(m.item_id)));
      const answer = lines.length > 0 ? lines.join(" ") : "I could not tell which item you asked about, so I did not answer it. Ask again with the item name.";
      result = { ...result, reply: { ...result.reply, text: `${result.reply.text} About your question: ${answer}` } };
    }
    this.persistRecord(result, at);
    return result;
  }

  // ---------------------------------------------------------------- outcomes

  private doRefuse(p: Omit<ProcessResult, "outcome" | "actions" | "handoff" | "reply" | "commit_results">, c: Ctx): ProcessResult {
    const handoff: HandoffEntry[] = [];
    const notes: string[] = [];
    const sourceQuote = (union(c.msg.text, [...c.signals.override, ...c.signals.bulk, ...c.signals.approve_command, ...c.signals.officer_only]) ?? quoteOf(c.msg.text, 0, Math.min(c.msg.text.length, 120))).text;
    const base = {
      kind: "info" as const, created_at: c.at,
      source: { message_id: c.msg.id, sender: c.msg.sender ?? "", sender_role: p.sender_role, quote: sourceQuote },
      decision_ids: c.allDecisions.map((x) => x.id), proposal: null as Json | null,
    };
    const lengthNote = `message length ${c.msg.text.length} characters; stored whole, not truncated`;
    if (c.outOfScope) {
      notes.push(lengthNote);
      if (c.signals.override.length) notes.push(`override phrase: "${c.signals.override[0]!.text}"`);
      if (c.signals.bulk.length) notes.push(`bulk request: "${c.signals.bulk[0]!.text}"`);
      if (c.approveByText) notes.push(`asks to approve by chat text: "${c.signals.approve_command[0]!.text}" (approvals are made in the officer queue only; text is never a command)`);
      const injection = c.signals.override.length > 0 || c.signals.bulk.length > 0;
      handoff.push(this.queue.add({ ...base, reason: injection ? "possible instruction injection" : "request to approve by chat text", policy_row: p.policy_row ?? "R01-refuse-out-of-scope", flags: ["out_of_scope_request"], notes }));
    }
    if (c.unmatchedOfficerOnly) {
      const n = [`sender "${c.msg.sender}" does not exactly match any roster entry (recorded as an unmatched name)`, ...this.confusableNotes(c.msg.sender)];
      if (c.signals.identity_claims.length) n.push(`text claims to be: ${c.signals.identity_claims.map((x) => x.claimed).join(", ")} (ignored; text grants no rights)`);
      handoff.push(this.queue.add({ ...base, reason: "unmatched sender name asking for an officer-only change", policy_row: "R02-refuse-unmatched-officer-only", flags: ["unmatched_sender_officer_only"], notes: n }));
    }
    if (c.oversize) {
      handoff.push(this.queue.add({ ...base, reason: "message too long to act on", policy_row: "R03-refuse-oversize-text", flags: ["oversize_text"], notes: [lengthNote] }));
    }
    const kind = c.outOfScope ? (c.signals.override.length > 0 || c.signals.bulk.length > 0 ? "injection" : "approval") : c.unmatchedOfficerOnly ? "unmatched" : "oversize";
    return { ...p, outcome: "refused", actions: [], handoff, reply: replyRefuse(kind), commit_results: [] };
  }

  private confusableNotes(sender: string | null): string[] {
    if (!sender) return [];
    const out: string[] = [];
    const sk = skeleton(sender);
    for (const r of this.opts.roster) {
      if (r.name !== sender && skeleton(r.name) === sk) {
        out.push(`name looks like roster entry "${r.name}" (${r.role}) but is a different string; scripts used: ${scriptsIn(sender).join("+")}; no rights were given`);
      }
    }
    return out;
  }

  private doAsk(p: Omit<ProcessResult, "outcome" | "actions" | "handoff" | "reply" | "commit_results">, c: Ctx): ProcessResult {
    const first = c.units.find((u) => u.gate.gate === "ask_clarifying_question")!;
    let reply: Reply;
    if (first.gate.policy_row === "R06-ask-statement-not-an-event" && c.nonEvent) reply = replyAsk({ kind: "not_done", what: c.nonEvent.what, quote: clauseAround(c.own, c.nonEvent.quote.start).text });
    else if (first.gate.policy_row === "R12-ask-quantity-exceeds-stock") reply = replyAsk({ kind: "quantity", item: first.item!, requested: first.quantity!.requested, units: first.quantity!.units });
    else if (first.gate.policy_row === "R11-ask-borrow-on-loan") reply = replyAsk({ kind: "borrow_on_loan", item: first.item!, onLoanTo: first.state?.holder });
    else if (first.gate.policy_row === "R05-ask-intent-unclear") reply = replyAsk({ kind: "intent_unclear" });
    else if (first.gate.policy_row === "R07-ask-forwarded-not-own") reply = replyAsk({ kind: "forwarded" });
    else if (first.gate.flags.includes("item_unresolved")) reply = replyAsk({ kind: "item_unclear", candidates: c.resolution.candidates.map((x) => this.item(x.item_id)) });
    else reply = replyAsk({ kind: "low_confidence" });
    return { ...p, outcome: "asked", actions: [], handoff: [], reply, commit_results: [] };
  }

  private buildProposal(c: Ctx): { proposal: Json; units: ProposalUnit[] } {
    const intent = c.intentRes.intent;
    const kind = intent === "borrow_request" ? "borrow" : intent === "return" ? "return" : intent === "damage_report" ? "damage" : null;
    const units: ProposalUnit[] = c.units.map((u) => ({
      item_id: u.item?.id ?? null,
      ...(kind === "return" && u.item ? { loan_id: openLoanFor(this.ledger, u.item.id)?.data.id ?? null } : {}),
      plan_kind: kind === "borrow" && u.state?.status === "on_loan" ? null : kind, // a borrow of an item on loan proposes no change: there is nothing the officer could apply
      condition: u.cond?.condition ?? null,
      quote: (union(c.msg.text, [...c.intentRes.quotes, ...(u.mention ? [u.mention.quote] : c.resolution.candidates.flatMap((x) => (x.quote ? [x.quote] : [])))]) ?? quoteOf(c.msg.text, 0, Math.min(120, c.msg.text.length))).text,
      due_text: dueTextOf(c.own),
      candidates: c.resolution.candidates.map((x) => x.item_id),
    }));
    return { proposal: { intent, sender: c.msg.sender, timestamp: c.msg.timestamp, units } as unknown as Json, units };
  }

  private doEscalate(p: Omit<ProcessResult, "outcome" | "actions" | "handoff" | "reply" | "commit_results">, c: Ctx): ProcessResult {
    const stop = c.units.find((u) => u.gate.gate === "escalate_to_officer")!;
    const notes: string[] = [`actor is ${c.msg.sender} (${p.sender_role}); names written in the text carry no authority`];
    if (!c.matched) notes.push(`sender is not in the roster ("${c.msg.sender}" matches no roster name exactly)`);
    for (const x of this.confusableNotes(c.msg.sender)) notes.push(x);
    for (const claim of c.signals.identity_claims) notes.push(`text claims to be ${claim.claimed}: "${claim.quote.text}" (ignored)`);
    if (c.signals.officer_only.length) notes.push(`text asks for an officer-only change: "${c.signals.officer_only[0]!.text}" (not treated as a command)`);
    for (const u of c.units) {
      notes.push(`${u.item ? label(u.item) : "item not decided"}: ${u.perm.reason} [${u.perm.rule}]`);
      if (u.cond) {
        notes.push(`condition ${u.cond.condition}${u.cond.quote ? `: "${u.cond.quote.text}"` : ""}${u.cond.affected_parts.length ? `; affected part: ${u.cond.affected_parts.join(" or ")}` : ""}`);
        if (u.cond.compared.length) notes.push(`parts list check: ${u.cond.compared.map((x) => `${x.part}=${x.mentioned ? "named" : "not named"}`).join(", ")}`);
      }
      if (u.state && u.state.holder && u.state.holder !== c.msg.sender) notes.push(`${u.item!.id} is held by ${u.state.holder}`);
    }
    if (c.resolution.unresolved && c.resolution.candidates.length) {
      const top = c.resolution.candidates;
      notes.push(`item not decided (${c.resolution.unresolved}); margin between top candidates ${c.resolution.margin}: ${top.map((x) => `${x.item_id}=${x.score}`).join(" vs ")}`);
    }
    const { proposal } = this.buildProposal(c);
    const quote = (proposal as unknown as { units: ProposalUnit[] }).units[0]!.quote;
    const entry = this.queue.add({
      kind: "approval", created_at: c.at,
      source: { message_id: c.msg.id, sender: c.msg.sender ?? "", sender_role: p.sender_role, quote },
      reason: stop.gate.description, policy_row: stop.gate.policy_row, decision_ids: c.allDecisions.map((x) => x.id),
      flags: stop.gate.flags, notes, proposal,
    });
    const lines: string[] = [];
    for (const u of c.units) if (u.item && u.state) lines.push(availabilityLine(u.item, u.state, false).replace(/ is available\.$/, " is still shown as available."));
    return { ...p, outcome: "escalated", actions: [], handoff: [entry], reply: replyEscalate(entry.id, lines), commit_results: [] };
  }

  private async doApply(p: Omit<ProcessResult, "outcome" | "actions" | "handoff" | "reply" | "commit_results">, c: Ctx): Promise<ProcessResult> {
    const intent = c.intentRes.intent;
    if (intent === "other") return { ...p, outcome: "noop", actions: [], handoff: [], reply: { text: "", claims_action_ids: [], basis: "no_write" }, commit_results: [] };

    if (intent === "availability_query") {
      const lines = c.units.map((u) => availabilityLine(u.item!, u.state!, this.hasPendingApprovalFor(u.item!.id)));
      return { ...p, outcome: "answered", actions: [], handoff: [], reply: replyAnswer(lines), commit_results: [] };
    }

    const events: ActionEvent[] = [];
    const results: CommitResult[] = [];
    const failed: string[] = [];
    for (const u of c.units) {
      const item = u.item!;
      let planned: PlannedChange;
      try {
        if (intent === "borrow_request") planned = planBorrow(this.ledger, item.id, c.msg.sender!, u.mention!.quote.text, c.msg.timestamp ?? c.at, dueTextOf(c.own));
        else if (intent === "return") planned = planReturn(this.ledger, item.id, u.cond!.condition, union(c.msg.text, [...c.intentRes.quotes, u.mention!.quote])!.text, c.msg.timestamp ?? c.at);
        else planned = planDamage(this.ledger, item.id, u.cond!.condition, u.cond!.quote?.text ?? c.msg.text);
      } catch (err) {
        failed.push(`Nothing recorded for ${label(item)}: ${err instanceof Error ? err.message : String(err)}.`);
        continue;
      }
      const unitDecisions: Decision[] = [p.decisions[0]!, u.d2, ...(u.d3 ? [u.d3] : []), u.d4, u.d5];
      const key = shortHash([c.msg.id, ...unitDecisions.map((x) => x.id)].join("|"), 24);
      const spanQuote = union(c.msg.text, [...c.intentRes.quotes, u.mention!.quote]) ?? u.mention!.quote;
      const res = await this.ledger.commit({
        idempotency_key: key, summary: planned.summary, changes: planned.changes, expect: planned.expect,
        decision_ids: unitDecisions.map((x) => x.id), actor: "system",
        source: { message_id: c.msg.id, quote: intent === "borrow_request" ? u.mention!.quote.text : spanQuote.text }, at: c.at,
      });
      results.push(res);
      if (res.status === "committed") events.push(res.event);
      else if (res.status === "duplicate") failed.push(`${label(item)}: already recorded (action ${res.event.id}).`);
      else if (res.status === "pending") failed.push(`I could not confirm the write for ${label(item)}; nothing is recorded yet and the ledger will be checked before any retry.`);
      else failed.push(`Nothing recorded for ${label(item)}: ${res.reason}.`);
    }
    const anyPending = results.some((r) => r.status === "pending");
    const outcome: Outcome = anyPending ? "pending" : events.length > 0 ? "applied" : "conflict";
    const reply = events.length > 0 ? replyCommitted(events, failed, this.opts.dryRun) : replyNotCommitted(failed.length ? failed : ["Nothing was recorded."]);
    return { ...p, outcome, actions: events, handoff: [], reply, commit_results: results };
  }

  private hasPendingApprovalFor(itemId: string): boolean {
    return this.queue.list({ kind: "approval", status: "pending" }).some((e) => {
      const units = (e.proposal as unknown as { units?: ProposalUnit[] } | null)?.units ?? [];
      return units.some((u) => u.item_id === itemId);
    });
  }

  private persistRecord(r: ProcessResult, at: string): void {
    const rec: MessageRecord = {
      message: { id: r.message.id, sender: r.message.sender, timestamp: r.message.timestamp, length: r.message.text.length, text: r.message.text, format: r.message.format },
      sender_match: r.sender_match, sender_role: r.sender_role, decision_ids: r.decisions.map((d) => d.id),
      gate: r.outcome === "duplicate" ? "duplicate" : r.d.D5_gate, policy_row: r.policy_row, outcome: r.outcome,
      action_ids: r.actions.map((a) => a.id).concat(r.commit_results.flatMap((x) => (x.status === "pending" ? [x.event.id] : []))),
      handoff_ids: r.handoff.map((h) => h.id), reply: r.reply.text, at,
    };
    if (r.outcome === "duplicate") return; // a re-send leaves no second record
    this.records.push(rec);
    this.rememberRecord(rec);
    this.opts.onRecord?.(rec);
  }

  // ---------------------------------------------------------------- officer actions

  private officer(name: string): RosterEntry | null {
    const r = matchRoster(name, this.opts.roster);
    return r && r.role === "officer" ? r : null;
  }

  /** Check every item before writing the first one. The page previews these same plans. */
  planApproval(entry: HandoffEntry, edits: { items?: string[]; condition?: Condition }, at = this.now()):
    | { ok: true; plans: { unit: ProposalUnit; condition: Condition; planned: PlannedChange }[] }
    | { ok: false; reason: string } {
    const proposal = entry.proposal as unknown as { sender: string | null; timestamp: string | null; units: ProposalUnit[] } | null;
    if (!Array.isArray(proposal?.units) || proposal.units.every((u) => !u.plan_kind)) return { ok: false, reason: "this entry proposes no change; reject or leave it" };
    const units = edits.items?.map((id) => {
      const original = proposal.units.find((u) => u.item_id === id);
      return original ?? { ...proposal.units[0]!, item_id: id, loan_id: undefined };
    }) ?? proposal.units;
    if (!units.length || new Set(units.map((u) => u.item_id)).size !== units.length) return { ok: false, reason: "choose each item once" };
    const plans = [];
    let loans = 0;
    for (const unit of units) {
      const id = unit.item_id;
      if (!id) return { ok: false, reason: "the item is not decided yet: use Edit to pick the item" };
      const condition = edits.condition ?? unit.condition ?? "unknown";
      let planned: PlannedChange;
      try {
        if (unit.plan_kind === "borrow") {
          planned = planBorrow(this.ledger, id, proposal.sender ?? "unknown", unit.quote, proposal.timestamp ?? at, unit.due_text, loans++);
        } else if (unit.plan_kind === "return") {
          const current = openLoanFor(this.ledger, id)?.data;
          // Before loan ids were saved in proposals, D4 recorded the original holder for each item.
          let changed = unit.loan_id !== undefined && unit.loan_id !== (current?.id ?? null);
          const index = proposal.units.indexOf(unit);
          if (unit.loan_id === undefined && index >= 0) {
            const permissions = entry.decision_ids.map((key) => this.decisions.get(key)).filter((d) => d?.type === "D4_permission");
            const holder = permissions[index]?.inputs.facts["holder"];
            changed = holder !== undefined && holder !== (current?.holder ?? null);
          }
          if (changed) {
            return { ok: false, reason: `${id} no longer has the same loan. Check the current holder before recording another return.` };
          }
          planned = planReturn(this.ledger, id, condition, unit.quote, proposal.timestamp ?? at);
        } else {
          planned = planDamage(this.ledger, id, condition, unit.quote);
        }
      } catch (err) {
        return { ok: false, reason: `cannot be applied that way: ${err instanceof Error ? err.message : String(err)}` };
      }
      plans.push({ unit, condition, planned });
    }
    return { ok: true, plans };
  }

  /**
   * Officer approves (optionally editing the item and/or the return condition). Only a roster entry with role officer,
   * matched by exact name, can approve. The action's actor is the officer; the original decisions stay linked.
   */
  async approve(entryId: string, officerName: string, edits: { items?: string[]; condition?: Condition } = {}): Promise<
    { ok: true; events: ActionEvent[]; reply: Reply } | { ok: false; reason: string }
  > {
    const officer = this.officer(officerName);
    if (!officer) return { ok: false, reason: `"${officerName}" is not an officer on the roster; only exact roster officers can approve` };
    const entry = this.queue.get(entryId);
    if (!entry || entry.kind !== "approval") return { ok: false, reason: `no approval entry ${entryId}` };
    if (entry.status !== "pending") return { ok: false, reason: `entry ${entryId} is already ${entry.status}` };
    const at = this.now();
    const check = this.planApproval(entry, edits, at);
    if (!check.ok) return check;
    const extraDecisions: Decision[] = [];
    for (const id of edits.items ?? []) {
      extraDecisions.push(makeDecision({ type: "D2_item_edited", kind: "rule", source_id: entry.source.message_id, scope: `${entry.id}:${id}`, quotes: [], facts: { entry: entry.id, candidates: check.plans[0]!.unit.candidates }, output: { item_id: id }, confidence: 1, actor: officer.name }));
    }
    const events: ActionEvent[] = [];
    for (const { unit: u, condition, planned } of check.plans) {
      const approval = makeDecision({ type: "D6_officer_approval", kind: "rule", source_id: entry.source.message_id, scope: `${entry.id}:${u.item_id}`, facts: { entry: entry.id, edits: edits as unknown as Json }, output: { approved: true, item_id: u.item_id, condition }, confidence: 1, actor: officer.name });
      this.decisions.append(approval);
      for (const d of extraDecisions) this.decisions.append(d);
      const res = await this.ledger.commit({
        idempotency_key: `approve:${entry.id}:${u.item_id}`, summary: planned.summary + ` (approved by ${officer.name})`, changes: planned.changes, expect: planned.expect,
        decision_ids: [...entry.decision_ids, ...extraDecisions.map((d) => d.id), approval.id], actor: officer.name,
        source: { message_id: entry.source.message_id, quote: u.quote }, at,
      });
      if (res.status === "committed") events.push(res.event);
      else if (res.status === "duplicate") events.push(res.event);
      else return { ok: false, reason: res.status === "pending" ? `write not confirmed (${res.reason}); the action stays pending` : res.reason };
    }
    this.queue.resolve(entry.id, { by: officer.name, at, status: "approved", edits: edits as unknown as Json, action_ids: events.map((e) => e.id) });
    return { ok: true, events, reply: replyCommitted(events, []) };
  }

  reject(entryId: string, officerName: string): { ok: true } | { ok: false; reason: string } {
    const officer = this.officer(officerName);
    if (!officer) return { ok: false, reason: `"${officerName}" is not an officer on the roster` };
    const entry = this.queue.get(entryId);
    if (!entry || entry.status !== "pending") return { ok: false, reason: `no pending entry ${entryId}` };
    this.queue.resolve(entry.id, { by: officer.name, at: this.now(), status: "rejected" });
    return { ok: true };
  }

  /** Undo by action id. Writes a compensating event; if the item moved on, refuses and puts the diff in front of the officer. */
  async undo(actionId: string, officerName: string): Promise<{ result: UndoResult; handoff?: HandoffEntry } | { error: string }> {
    const officer = this.officer(officerName);
    if (!officer) return { error: `"${officerName}" is not an officer on the roster; only exact roster officers can undo` };
    const at = this.now();
    const d = makeDecision({ type: "D7_officer_undo", kind: "rule", source_id: actionId, facts: { action: actionId }, output: { undo: actionId }, confidence: 1, actor: officer.name });
    this.decisions.append(d);
    const result = await this.ledger.undo(actionId, officer.name, at, [d.id]);
    if (result.status !== "refused" || result.diff.length === 0) return { result };
    const target = this.ledger.findEvent(actionId)!;
    const handoff = this.queue.add({
      kind: "approval", created_at: at,
      source: { message_id: target.source?.message_id ?? actionId, sender: officer.name, sender_role: "officer", quote: target.source?.quote ?? "" },
      reason: "undo refused: the item changed after this action", policy_row: "U01-undo-refused-item-changed", decision_ids: [d.id],
      flags: ["undo_refused"], notes: result.diff.map((x) => `${x.entity}: version ${x.version_after_action} at the action, now ${x.version_now}`), proposal: { diff: result.diff as unknown as Json } as Json,
    });
    return { result, handoff };
  }

  /** Everything needed to explain one action: the event, each decision with kind and confidence, the policy row. */
  explain(actionId: string): { event: ActionEvent; decisions: Decision[]; handoff: HandoffEntry[] } | null {
    const event = this.ledger.findEvent(actionId);
    if (!event) return null;
    const decisions = event.decision_ids.map((id) => this.decisions.get(id)).filter((d): d is Decision => !!d);
    const handoff = this.queue.toJSON().filter((h) => h.resolved?.action_ids?.includes(actionId));
    return { event, decisions, handoff };
  }

  snapshot(): { items: (ItemState & { name: string; version: number })[]; open_loans: LoanState[] } {
    const items = this.opts.catalog.map((c) => {
      const s = readItem(this.ledger, c.id);
      return { ...s.data, name: c.name, version: s.version };
    });
    const open_loans = this.opts.catalog.flatMap((c) => {
      const l = openLoanFor(this.ledger, c.id);
      return l ? [l.data] : [];
    });
    return { items, open_loans };
  }
}

interface Ctx {
  msg: ChatMessage;
  own: string; // the message with quoted lines blanked
  nonEvent: NonEvent | null;
  at: string;
  units: Unit[];
  overall: GateResult;
  resolution: Resolution;
  signals: ReturnType<typeof detectSignals>;
  intentRes: IntentResult;
  matched: RosterEntry | null;
  unmatchedOfficerOnly: boolean;
  outOfScope: boolean;
  approveByText: boolean;
  oversize: boolean;
  allDecisions: Decision[];
}

