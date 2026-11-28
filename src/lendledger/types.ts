export type ItemStatus = "available" | "on_loan" | "needs_inspection" | "needs_repair" | "missing";
export type Role = "member" | "officer" | "guest";
export type Intent = "borrow_request" | "return" | "damage_report" | "availability_query" | "other";
export type Condition = "ok" | "parts_missing" | "damaged" | "unknown";
export type Permission = "allowed" | "needs_officer" | "denied";
export type Gate = "apply" | "ask_clarifying_question" | "escalate_to_officer" | "refuse";
export type Impact = "low" | "medium" | "high";

export interface CatalogItem {
  id: string;
  name: string;
  aliases: string[];
  parts: string[];
  status: ItemStatus;
  holder?: string;
  /** How many physical units this catalog entry stands for. Absent means 1 (one entry, one thing on the shelf). */
  units?: number;
}

export interface RosterEntry {
  name: string;
  phone_suffix?: string;
  role: Role;
}

/** The mutable part of an item. Names, aliases and parts come from the catalog file. */
export interface ItemState {
  id: string;
  status: ItemStatus;
  holder: string | null;
  condition_notes: string | null;
}

export interface LoanState {
  id: string;
  item_id: string;
  holder: string;
  out_at: string | null;
  due_text: string | null;
  returned_at: string | null;
  return_condition: Condition | null;
  source_quote: string | null;
  baseline?: boolean; // loan that already existed in the catalog file (no message behind it)
}

export interface ChatMessage {
  id: string;
  sender: string | null; // null: the chat line has no sender (system notice)
  text: string;
  timestamp: string | null; // "YYYY-MM-DDTHH:MM" as written in the export, no time zone
  raw: string;
  format: "whatsapp_bracket" | "whatsapp_dash" | "plain";
  line_no: number;
}
