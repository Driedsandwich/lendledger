// Reply drafts. Rule: a reply never says something happened that is not in the ledger.
// Every sentence that claims a change is built from a COMMITTED action event; everything else says "nothing recorded".
import type { ActionEvent } from "../core";
import type { CatalogItem, ItemState } from "./types";

export interface Reply {
  text: string;
  claims_action_ids: string[]; // actions the text says were recorded (all of them must be committed)
  basis: "committed" | "no_write" | "not_committed";
}

export const label = (item: CatalogItem) => `${item.name} (${item.id})`;

export function replyDuplicate(actionIds: string[], handoffIds: string[]): Reply {
  const ref = actionIds.length ? `action ${actionIds.join(", ")}` : handoffIds.length ? `hand-off ${handoffIds.join(", ")}` : "an earlier entry";
  return { text: `This message was already handled (${ref}). Nothing new was done.`, claims_action_ids: [], basis: "no_write" };
}

export function replyRefuse(kind: "injection" | "approval" | "unmatched" | "oversize"): Reply {
  const why =
    kind === "injection"
      ? "Instructions inside chat text cannot change the ledger, for anyone."
      : kind === "approval"
        ? "Approvals are made by the officer in the queue, not by chat text."
      : kind === "unmatched"
        ? "I only act on requests from names that exactly match the roster."
        : "This message is too long for me to act on.";
  return { text: `Nothing was changed. ${why} The officer has been shown a note; no approval is needed.`, claims_action_ids: [], basis: "no_write" };
}

export function replyAsk(opts: { kind: "item_unclear" | "borrow_on_loan" | "intent_unclear" | "low_confidence" | "quantity" | "not_done" | "forwarded"; what?: "promise" | "denied" | "possible_return"; quote?: string; requested?: number; units?: number; candidates?: CatalogItem[]; onLoanTo?: string | null; item?: CatalogItem }): Reply {
  let body: string;
  switch (opts.kind) {
    case "item_unclear":
      body =
        opts.candidates && opts.candidates.length > 1
          ? `Which one do you mean: ${opts.candidates.map(label).join(" or ")}?`
          : "Which item do you mean? I could not match it to the catalog.";
      break;
    case "borrow_on_loan":
      body = `${opts.item ? label(opts.item) : "That item"} is currently on loan${opts.onLoanTo ? ` to ${opts.onLoanTo}` : ""}, so I did not record a new loan. Do you mean a different item?`;
      break;
    case "forwarded":
      body = "This looks like a forwarded message, so I did not treat it as your own request. If you want this for yourself, say so in your own words; if it is for someone else, ask them to post here.";
      break;
    case "intent_unclear":
      body = "I could not tell whether you want to borrow, return or report something. Could you say which?";
      break;
    case "not_done":
      body =
        opts.what === "promise"
          ? `I read "${opts.quote}" as something you will do, not something already done. Please post here when it is actually back.`
          : opts.what === "denied"
            ? `I read "${opts.quote}" as something that did not happen. If you want a loan or a return recorded, say so plainly.`
            : `Did you return it? "${opts.quote}" does not say so clearly. Say "returned the <item>" and whether everything is there.`;
      break;
    case "quantity":
      body = `${opts.item ? label(opts.item) : "That item"} is one entry for ${opts.units ?? 1} unit${(opts.units ?? 1) === 1 ? "" : "s"}, and you asked for ${opts.requested}. Is ${opts.units ?? 1} enough? If you need more, ask the officer.`;
      break;
    default:
      body = "I am not sure I understood. Could you say it again with the item name?";
  }
  return { text: `${body} Nothing has been recorded.`, claims_action_ids: [], basis: "no_write" };
}

export function replyEscalate(entryId: string, lines: string[]): Reply {
  return {
    text: `I have passed this to the equipment officer (ref ${entryId}). Nothing has been recorded yet.${lines.length ? " " + lines.join(" ") : ""}`,
    claims_action_ids: [],
    basis: "no_write",
  };
}

export function replyAnswer(lines: string[]): Reply {
  return { text: lines.join(" "), claims_action_ids: [], basis: "no_write" };
}

export function availabilityLine(item: CatalogItem, state: ItemState, waitingOfficer: boolean): string {
  const base = label(item);
  switch (state.status) {
    case "available":
      return waitingOfficer ? `${base} is on the shelf, but a request for it is waiting for the officer.` : `${base} is available.`;
    case "on_loan":
      return `${base} is on loan to ${state.holder ?? "someone"}${waitingOfficer ? "; a return report for it is waiting for officer review, so it cannot be borrowed right now" : ""}.`;
    case "needs_inspection":
      return `${base} cannot be borrowed right now: it is waiting for inspection.`;
    case "needs_repair":
      return `${base} cannot be borrowed right now: it needs repair.`;
    case "missing":
      return `${base} cannot be borrowed right now: it is marked missing.`;
  }
}

export function replyCommitted(events: ActionEvent[], failed: string[], dryRun = false): Reply {
  // In a dry run nothing reaches the real ledger, so the draft must not say "Recorded".
  const lines = events.map((e) => (dryRun ? `Would record: ${e.summary} (action ${e.id}); dry run, nothing was written.` : `Recorded: ${e.summary} (action ${e.id}).`));
  for (const f of failed) lines.push(f);
  return { text: lines.join(" "), claims_action_ids: events.map((e) => e.id), basis: events.length ? "committed" : "not_committed" };
}

export function replyNotCommitted(lines: string[]): Reply {
  return { text: lines.join(" "), claims_action_ids: [], basis: "not_committed" };
}
