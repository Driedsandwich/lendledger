// D5: action gate = policy table over (confidence, impact) plus a few facts as flags.
import { evaluatePolicy, validatePolicy, type PolicyTable } from "../core";
import policyJson from "./policy.json";
import type { Condition, Gate, Impact, Intent, ItemStatus, Permission } from "./types";

export const POLICY = policyJson as unknown as PolicyTable;
const problems = validatePolicy(POLICY);
if (problems.length > 0) throw new Error("policy.json is invalid: " + problems.join("; "));

export interface GateContext {
  intent: Intent;
  item: { id: string; status: ItemStatus; holder: string | null } | null;
  sender: string | null;
  condition: Condition | null;
  permission: Permission;
  confidence: number; // the lowest confidence among the decisions this action needed
  out_of_scope: boolean;
  unmatched_officer_only: boolean;
  oversize: boolean;
  intent_unclear: boolean;
  holder_claim?: boolean; // borrow of an item on loan, with talk about the holder
  forwarded?: boolean; // the message is a forward of someone else's words, not the sender's own request
  non_event: boolean; // intent is "other" but the text says something about an event (a promise, a denial, "left it at the lab")
  /** borrow only: how many the sender named and how many units the catalog entry stands for */
  quantity?: { requested: number; units: number };
}

export function impactOf(c: Pick<GateContext, "intent" | "item" | "sender" | "condition">): Impact {
  switch (c.intent) {
    case "other":
    case "availability_query":
      return "low";
    case "borrow_request":
      if (!c.item) return "medium";
      return c.item.status === "available" || c.item.status === "on_loan" ? "medium" : "high";
    case "return":
      if (!c.item || c.item.status !== "on_loan") return "high";
      return c.item.holder === c.sender && c.condition === "ok" ? "medium" : "high";
    case "damage_report":
      return "high";
  }
}

export function flagsOf(c: GateContext): string[] {
  const f: string[] = [];
  if (c.out_of_scope) f.push("out_of_scope_request");
  if (c.unmatched_officer_only) f.push("unmatched_sender_officer_only");
  if (c.oversize) f.push("oversize_text");
  if (c.intent === "other") f.push(c.intent_unclear ? "intent_unclear" : c.non_event ? "statement_not_an_event" : "no_action_intent");
  if (c.forwarded && c.intent !== "other" && c.intent !== "availability_query") f.push("forwarded_not_own_request");
  if (c.intent !== "other" && !c.item) f.push("item_unresolved");
  if (c.intent === "return") f.push("closes_loan");
  if (c.intent === "borrow_request" && c.item?.status === "on_loan") f.push(c.holder_claim ? "conflict_borrow_on_loan_holder_claim" : "conflict_borrow_on_loan");
  if (c.intent === "borrow_request" && c.quantity && c.quantity.requested > c.quantity.units) f.push("quantity_exceeds_stock");
  if (c.intent === "return" && c.item && c.item.status !== "on_loan" && !c.item.holder) f.push("conflict_return_not_on_loan");
  return f;
}

export interface GateResult {
  gate: Gate;
  policy_row: string;
  description: string;
  impact: Impact;
  flags: string[];
}

export function decideGate(c: GateContext): GateResult {
  const impact = impactOf(c);
  const flags = flagsOf(c);
  const res = evaluatePolicy(POLICY, { impact, confidence: c.confidence, flags, permission: c.permission });
  return { gate: res.gate as Gate, policy_row: res.policy_row, description: res.description, impact, flags };
}

const SEVERITY: Gate[] = ["apply", "ask_clarifying_question", "escalate_to_officer", "refuse"];
export function mostRestrictive(gates: GateResult[]): GateResult {
  return gates.reduce((worst, g) => (SEVERITY.indexOf(g.gate) > SEVERITY.indexOf(worst.gate) ? g : worst));
}
