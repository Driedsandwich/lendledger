// Turns an approved decision into the exact state changes (item + loan). Reads current state through the ledger.
import type { ActionLedger } from "../core";
import type { Json } from "../core";
import type { Condition, ItemState, ItemStatus, LoanState } from "./types";

export const itemKey = (id: string) => `item:${id}`;
export const loanKey = (id: string) => `loan:${id}`;

export function readItem(ledger: ActionLedger, id: string): { data: ItemState; version: number } {
  const s = ledger.get(itemKey(id));
  if (!s.data) throw new Error(`unknown item ${id}`);
  return { data: s.data as unknown as ItemState, version: s.version };
}

export function openLoanFor(ledger: ActionLedger, itemId: string): { key: string; data: LoanState; version: number } | null {
  for (const key of ledger.entityKeys("loan:")) {
    const s = ledger.get(key);
    const d = s.data as unknown as LoanState | null;
    if (d && d.item_id === itemId && d.returned_at === null) return { key, data: d, version: s.version };
  }
  return null;
}

/** Loan ids are never reused: a compensated (cancelled) loan keeps its key. */
export function nextLoanId(ledger: ActionLedger, offset = 0): string {
  const created = ledger.entityKeys("loan:").filter((k) => !k.startsWith("loan:LB-")).length; // LB- = loans already in the catalog file
  return "L" + String(created + offset + 1).padStart(3, "0");
}

export function statusAfterReturn(condition: Condition): ItemStatus {
  switch (condition) {
    case "ok":
      return "available";
    case "damaged":
      return "needs_repair";
    case "parts_missing":
    case "unknown":
      return "needs_inspection";
  }
}

export interface PlannedChange {
  changes: { entity: string; after: Json | null }[];
  expect: Record<string, number>;
  summary: string;
}

export function planBorrow(ledger: ActionLedger, itemId: string, holder: string, quote: string, at: string, dueText: string | null, offset = 0): PlannedChange {
  const item = readItem(ledger, itemId);
  if (item.data.status === "on_loan" || openLoanFor(ledger, itemId)) throw new Error(`${itemId} is already on loan`);
  const loanId = nextLoanId(ledger, offset);
  const loan: LoanState = { id: loanId, item_id: itemId, holder, out_at: at, due_text: dueText, returned_at: null, return_condition: null, source_quote: quote };
  const after: ItemState = { ...item.data, status: "on_loan", holder, condition_notes: item.data.condition_notes };
  return {
    changes: [
      { entity: itemKey(itemId), after: after as unknown as Json },
      { entity: loanKey(loanId), after: loan as unknown as Json },
    ],
    expect: { [itemKey(itemId)]: item.version },
    summary: `${itemId} lent to ${holder} (loan ${loanId})`,
  };
}

export function planReturn(ledger: ActionLedger, itemId: string, condition: Condition, quote: string, at: string): PlannedChange {
  const item = readItem(ledger, itemId);
  const loan = openLoanFor(ledger, itemId);
  // A damage report changes the condition while the holder still has the item.
  if (!loan || item.data.holder !== loan.data.holder) throw new Error(`${itemId} has no open loan`);
  const status = statusAfterReturn(condition);
  const itemAfter: ItemState = { ...item.data, status, holder: null, condition_notes: condition === "ok" ? item.data.condition_notes : quote };
  const loanAfter: LoanState = { ...loan.data, returned_at: at, return_condition: condition };
  return {
    changes: [
      { entity: itemKey(itemId), after: itemAfter as unknown as Json },
      { entity: loan.key, after: loanAfter as unknown as Json },
    ],
    expect: { [itemKey(itemId)]: item.version, [loan.key]: loan.version },
    summary: `${itemId} returned by ${loan.data.holder}, condition ${condition} -> ${status}`,
  };
}

export function planDamage(ledger: ActionLedger, itemId: string, condition: Condition, quote: string): PlannedChange {
  const item = readItem(ledger, itemId);
  const status: ItemStatus = condition === "damaged" ? "needs_repair" : "needs_inspection";
  const after: ItemState = { ...item.data, status, condition_notes: quote };
  return { changes: [{ entity: itemKey(itemId), after: after as unknown as Json }], expect: { [itemKey(itemId)]: item.version }, summary: `${itemId} reported ${condition}; status ${item.data.status} -> ${status}` };
}
