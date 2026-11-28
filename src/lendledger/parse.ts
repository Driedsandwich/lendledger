// WhatsApp export reader. Two header forms:
//   [dd/mm/yy, hh:mm] Name: text            (bracket form)
//   dd/mm/yyyy, hh:mm - Name: text          (dash form)
// A line without a header continues the previous message. A header whose rest has no "Name: " part is a
// system notice (encryption banner, "X added Y", ...) and is skipped: it never becomes a member message.
import { shortHash } from "../core";
import { contextOnlyReason } from "./text";
import type { ChatMessage } from "./types";

export interface ParseResult {
  messages: ChatMessage[];
  skipped: { line_no: number; raw: string; reason: string }[];
}

const TIME = String.raw`(\d{1,2}):(\d{2})(?::\d{2})?(?:\s*([AaPp][Mm]))?`;
const DATE = String.raw`(\d{1,2})\/(\d{1,2})\/(\d{2,4})`;
const BRACKET = new RegExp(String.raw`^\[${DATE},\s*${TIME}\]\s*(.*)$`, "s");
const DASH = new RegExp(String.raw`^${DATE},\s*${TIME}\s+[-–]\s+(.*)$`, "s");

const SYSTEM_WORDS = /(end-to-end encrypted|created (?:this )?group|changed (?:the )?(?:subject|group|this group|their phone)|added|removed|left$|joined using|security code|you were added|pinned a message|deleted this message)/i;

export function messageId(sender: string | null, timestamp: string | null, text: string): string {
  return "m_" + shortHash([sender ?? "", timestamp ?? "", text.trim()].join("␟"), 12);
}

function isoOf(d: string, mo: string, y: string, h: string, mi: string, ap?: string): string | null {
  let year = Number(y);
  if (y.length <= 2) year += 2000;
  const month = Number(mo);
  const day = Number(d);
  let hour = Number(h);
  if (ap) {
    const pm = ap.toLowerCase() === "pm";
    if (hour === 12) hour = pm ? 12 : 0;
    else if (pm) hour += 12;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || Number(mi) > 59) return null;
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(year, 4)}-${p(month)}-${p(day)}T${p(hour)}:${p(Number(mi))}`;
}

/** Splits "Name: text". Returns null for system notices. The name is kept exactly as written. */
function splitSender(rest: string): { sender: string; text: string } | null {
  const i = rest.indexOf(": ");
  if (i <= 0) return null;
  const name = rest.slice(0, i).replace(/^~\s*/, "");
  if (name.length === 0 || name.length > 60 || /["“”\n]/.test(name) || SYSTEM_WORDS.test(name)) return null;
  return { sender: name, text: rest.slice(i + 2) };
}

export function parseExport(input: string, opts: { defaultSender?: string } = {}): ParseResult {
  const messages: ChatMessage[] = [];
  const skipped: ParseResult["skipped"] = [];
  const lines = input.replace(/\r\n?/g, "\n").split("\n");
  let current: ChatMessage | null = null;
  let skippingNotice = false;
  let sawHeader = false;

  const flush = () => {
    if (current) {
      current.text = current.text.replace(/\n+$/g, "");
      const why = contextOnlyReason(current.text);
      if (why) {
        skipped.push({ line_no: current.line_no, raw: current.raw, reason: why });
      } else {
        current.id = messageId(current.sender, current.timestamp, current.text);
        messages.push(current);
      }
    }
    current = null;
  };

  lines.forEach((rawLine, idx) => {
    // invisible marks WhatsApp adds around headers; the narrow no-break space sits before am/pm
    const line = rawLine.replace(/[‎‏﻿]/g, "").replace(/[  ]/g, " ");
    const m = BRACKET.exec(line) ?? DASH.exec(line);
    if (m) {
      sawHeader = true;
      flush();
      skippingNotice = false;
      const format = line.startsWith("[") ? "whatsapp_bracket" : "whatsapp_dash";
      const [, d, mo, y, h, mi, ap, rest] = m as unknown as string[];
      const timestamp = isoOf(d!, mo!, y!, h!, mi!, ap);
      const who = splitSender(rest ?? "");
      if (!who) {
        skippingNotice = true;
        skipped.push({ line_no: idx + 1, raw: rawLine, reason: "system notice (no sender)" });
        return;
      }
      current = { id: "", sender: who.sender, text: who.text, timestamp, raw: rawLine, format, line_no: idx + 1 };
      return;
    }
    if (current) {
      current.text += "\n" + rawLine;
      current.raw += "\n" + rawLine;
    } else if (skippingNotice) {
      skipped.push({ line_no: idx + 1, raw: rawLine, reason: "continuation of a system notice" });
    }
  });
  flush();

  if (!sawHeader && input.trim().length > 0) {
    // not an export: one plain message from the sender the caller supplies
    const text = input.trim();
    const why = contextOnlyReason(text);
    if (why) return { messages: [], skipped: [...skipped, { line_no: 1, raw: input, reason: why }] };
    const sender = opts.defaultSender ?? null;
    return { messages: [{ id: messageId(sender, null, text), sender, text, timestamp: null, raw: input, format: "plain", line_no: 1 }], skipped };
  }
  return { messages, skipped };
}
