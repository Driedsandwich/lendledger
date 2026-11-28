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

/** Removes the invisible marks at the very start of a line and turns no-break spaces into spaces inside the date and time only. */
export function normaliseHeader(rawLine: string): string {
  const line = rawLine.replace(/^[\u200e\u200f\ufeff]+/, "");
  const end = line.search(/\] | - /); // the header ends at "] " (format 1) or " - " (format 2)
  if (end < 0 || end > 40) return line;
  return line.slice(0, end).replace(/[\u200e\u200f\ufeff]/g, "").replace(/[\u00a0\u202f]/g, " ") + line.slice(end);
}

/** Splits "Name: text". Returns null for system notices. The name is kept exactly as written. */
function splitSender(rest: string): { sender: string; text: string } | null {
  const i = rest.indexOf(": ");
  if (i <= 0) return null;
  // "~ Name" is how WhatsApp shows a self-chosen profile name that is not a contact saved on the exporting phone: anyone can
  // choose it. The "~ " is kept, so such a name never matches a roster entry (it is treated as an unverified sender).
  const name = rest.slice(0, i);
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
    // Invisible marks WhatsApp adds before a header are removed only at the start of the line, and the (narrow) no-break
    // space before am/pm only inside the date and time. The sender name is never normalised: a name with an invisible
    // mark or a no-break space inside it looks the same on screen but is a different name, so it must not match the roster.
    const line = normaliseHeader(rawLine);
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
