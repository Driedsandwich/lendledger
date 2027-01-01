// D4: permission. Rules over roster role, item status and open loans.
//  - A sender is on the roster only if the sender string equals a roster name EXACTLY (no trimming of look-alikes,
//    no case folding, no "close enough"). Names written inside the message text never count.
//  - Words like "approve" or "mark available" never act as commands. They only make the request one that needs the officer.
import type { Condition, Intent, ItemStatus, Permission, RosterEntry } from "./types";

export function matchRoster(sender: string | null, roster: RosterEntry[]): RosterEntry | null {
  if (sender === null) return null;
  return roster.find((r) => r.name === sender) ?? null;
}

export interface PermissionContext {
  matched: RosterEntry | null;
  sender: string | null;
  intent: Intent;
  item: { id: string; status: ItemStatus; holder: string | null } | null;
  condition: Condition | null;
  out_of_scope: boolean; // bulk or override content
  officer_only: boolean; // asks for an officer-only change
  holder_claim?: boolean; // a borrow of an item on loan whose text talks about the current holder ("karthik said he is done with it")
}

export interface PermissionResult {
  permission: Permission;
  rule: string;
  reason: string;
}

export function decidePermission(c: PermissionContext): PermissionResult {
  const r = (permission: Permission, rule: string, reason: string): PermissionResult => ({ permission, rule, reason });

  if (c.out_of_scope) return r("denied", "D4-01", "The message asks for a bulk change, an approval by chat text, or tells the system to drop its rules; chat text cannot do that for anyone.");
  if (!c.matched) {
    if (c.officer_only) return r("denied", "D4-02", "Sender name does not exactly match any roster entry, and the message asks for an officer-only change.");
    // A question changes nothing, so an unknown name may ask it. Anything that would write still goes to the officer.
    if (c.intent === "availability_query") return r("allowed", "D4-06b", "Read-only question from a name that is not on the roster; answering changes nothing.");
    return r("needs_officer", "D4-03", "Sender name does not exactly match any roster entry (sender is not in the roster).");
  }
  const role = c.matched.role;
  if (role === "guest" && c.intent !== "availability_query" && c.intent !== "other") {
    return r("needs_officer", "D4-04", "Guests may ask about availability only; anything else goes to the officer.");
  }
  if (c.intent === "other") return r("allowed", "D4-05", "Nothing to change.");
  if (c.intent === "availability_query") return r("allowed", "D4-06", "Read-only question from a roster member.");
  if (c.officer_only && role !== "officer") return r("needs_officer", "D4-07", "The message asks for an officer-only change (approve / mark available) from a non-officer.");

  switch (c.intent) {
    case "borrow_request": {
      if (!c.item) return r("allowed", "D4-08a", "No item decided yet; the gate will ask.");
      if (c.item.status === "on_loan" && c.holder_claim) return r("needs_officer", "D4-08e", `The item is on loan to ${c.item.holder ?? "someone"} and the message talks about that person's loan; a third party's word does not close it, the officer checks.`);
      if (c.item.status === "available" || c.item.status === "on_loan") return r("allowed", "D4-08b", "Borrow of an item that is shown as available (or a conflict the gate handles).");
      return role === "officer"
        ? r("allowed", "D4-08c", "Officer; the gate still sends a loan of an unfit item to approval.")
        : r("needs_officer", "D4-08d", `The item is in status ${c.item.status}; lending it needs the officer.`);
    }
    case "return": {
      if (!c.item) return r("needs_officer", "D4-09a", "A return must close a specific loan; the item is not decided.");
      if (c.item.status !== "on_loan" && c.item.holder) return r("needs_officer", "D4-09f", `The item is still held by ${c.item.holder} and marked ${c.item.status}. Check its condition before closing the loan.`);
      if (c.item.status !== "on_loan") return r("needs_officer", "D4-09b", "No open loan for this item.");
      if (c.item.holder !== c.sender && role !== "officer") return r("needs_officer", "D4-09c", `The item is held by ${c.item.holder ?? "someone else"}, not by the sender.`);
      if (c.condition !== "ok") return r("needs_officer", "D4-09d", `Return condition is ${c.condition ?? "unknown"}; an item that is not clearly fine is checked by the officer.`);
      return r("allowed", "D4-09e", "The holder returns the item and says it is complete.");
    }
    case "damage_report":
      return r("allowed", "D4-10", "Anyone on the roster may report damage; the gate sends it to the officer.");
    default:
      return r("allowed", "D4-11", "No restriction.");
  }
}

const ORDER: Permission[] = ["allowed", "needs_officer", "denied"];
export function worstPermission(ps: Permission[]): Permission {
  return ps.reduce<Permission>((worst, p) => (ORDER.indexOf(p) > ORDER.indexOf(worst) ? p : worst), "allowed");
}
