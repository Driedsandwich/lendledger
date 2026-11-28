// Gear Ledger demo page. Runs the real LendLedger engine in this browser tab: no server, no key, no network request.
// All page logic that is not drawing lives in src/web/session.ts (and is tested against the CLI). Chat text is only ever
// put on the page with textContent, never as HTML.
import {
  COND_WORD,
  GATE_MARK,
  ROLE_WORD,
  STATUS_MARK,
  STATUS_ORDER,
  STATUS_WORD,
  Session,
  localStamp,
  type BadgeGroup,
  type DecisionRow,
  type Edits,
  type MessageEntry,
  type NoteEntry,
} from "../src/web/session";
import { DEFAULT_WORLD, EXAMPLE_CHAT, cloneWorld, parseWorld } from "../src/web/world";
import type { Condition, ItemStatus } from "../src/lendledger/types";
import type { HandoffEntry } from "../src/core";

// ------------------------------------------------------------------ tiny DOM helpers
type Child = Node | string | number | null | false | undefined;
type Props = Record<string, string | number | boolean | undefined>;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (typeof v === "boolean" && k.startsWith("aria-")) {
      el.setAttribute(k, String(v));
      continue;
    }
    if (v === undefined || v === false) continue;
    if (k === "class") el.className = String(v);
    else if (k === "disabled" || k === "hidden" || k === "checked" || k === "selected") (el as unknown as Record<string, unknown>)[k] = v;
    else if (k === "value") (el as unknown as { value: string }).value = String(v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids) if (c !== null && c !== false && c !== undefined) el.append(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  return el;
}
const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtStamp(stamp: string | null, fallbackIso: string): string {
  const m = stamp ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(stamp) : null;
  if (m) return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}, ${m[4]}:${m[5]}`;
  const d = new Date(fallbackIso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}
const fmtClock = (iso: string) => {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

// ------------------------------------------------------------------ state
type View = "main" | "activity" | "how";
type Pane = "timeline" | "inventory" | "roster";
const OTHER = "__other__";

interface UI {
  session: Session;
  view: View;
  pane: Pane;
  postAs: string; // roster name or OTHER
  otherName: string;
  filter: BadgeGroup | "all";
  statusFilter: ItemStatus | null;
  opened: Set<number>;
  closed: Set<number>;
  editing: Set<string>;
  edits: Map<string, Edits>;
  notes: Map<number, string[]>;
  resetArmed: boolean;
  focusKey: string | null;
}

let ui: UI;

async function freshSession(world = DEFAULT_WORLD): Promise<Session> {
  return Session.create(cloneWorld(world));
}

function actingName(): string | null {
  return ui.postAs === OTHER ? (ui.otherName.trim() || null) : ui.postAs;
}
function actingRole() {
  return ui.session.roleOf(actingName());
}
const isOfficer = () => actingRole() === "officer";

function say(text: string, tone: "info" | "error" = "info"): void {
  const el = $("status");
  el.textContent = text;
  el.dataset.tone = tone;
}

// ------------------------------------------------------------------ small pieces
function nameBlock(name: string | null, showRole = true): HTMLElement {
  const s = ui.session;
  const last4 = s.last4(name);
  const role = s.roleOf(name);
  return h("span", { class: "who-name" },
    h("strong", {}, name ?? "(no sender)"),
    last4 ? h("span", { class: "last4", title: "Last 4 digits of the roster phone number" }, `…${last4}`) : null,
    showRole ? h("span", { class: `role role-${role}` }, ROLE_WORD[role]) : null);
}

function badgeEl(b: { key: string; label: string; mark: string }): HTMLElement {
  return h("span", { class: `badge badge-${b.key}` }, h("span", { class: "mark", "aria-hidden": "true" }, b.mark), b.label);
}

function confBar(c: number | null): HTMLElement {
  if (c === null) return h("span", { class: "conf conf-na" }, "–");
  return h("span", { class: "conf" }, h("span", { class: "conf-num" }, c.toFixed(2)), h("span", { class: "conf-bar", role: "img", "aria-label": `confidence ${c.toFixed(2)} of 1` }, h("span", { class: "conf-fill", style: `width:${Math.round(c * 100)}%` })));
}

function rowEl(r: DecisionRow): HTMLElement {
  const tag = r.kind ? h("span", { class: `kind kind-${r.kind}` }, r.kind.toUpperCase()) : h("span", { class: "kind kind-none" }, "n/a");
  return h("li", { class: `drow drow-${r.code}` },
    h("span", { class: "d-label" }, h("span", { class: "d-code" }, r.code), r.label, r.item ? h("span", { class: "d-item" }, r.item) : null),
    h("span", { class: "d-value" }, r.value),
    tag,
    confBar(r.confidence),
    h("span", { class: "d-reason" }, r.reason));
}

const LEGEND = h("p", { class: "legend" },
  h("span", { class: "kind kind-rule" }, "RULE"), " fixed pattern or table  ",
  h("span", { class: "kind kind-matcher" }, "MATCHER"), " name match  ",
  h("span", { class: "kind kind-llm" }, "LLM"), " model call (off on this page)  ·  confidence 0 to 1 is counted from the text: a loan needs 0.80, damage always goes to the officer");
const legendEl = () => LEGEND.cloneNode(true) as HTMLElement;

// ------------------------------------------------------------------ officer footers
function officerOnly(): HTMLElement {
  return h("div", { class: "officer-only" },
    h("span", {}, h("strong", {}, "Officer only."), " Approve, Edit, Reject and Undo are for the equipment officer. You are acting as ", h("strong", {}, actingName() ?? "someone unknown"), ` (${ROLE_WORD[actingRole()]}).`),
    ui.session.firstOfficer() ? h("button", { type: "button", class: "btn btn-small", "data-act": "act-officer" }, `Act as ${ui.session.firstOfficer()!.name}`) : null);
}

function handoffBlock(entryN: number, hand: HandoffEntry): HTMLElement {
  const s = ui.session;
  const officer = isOfficer();
  const wrap = h("div", { class: "handoff" });
  if (hand.kind === "info") {
    wrap.append(h("div", { class: "info-flag" },
      h("div", { class: "info-title" }, h("span", { class: "mark", "aria-hidden": "true" }, "i"), `Note for the officer: ${hand.reason}`, h("span", { class: "muted" }, " · needs no approval")),
      h("ul", { class: "notes" }, ...hand.notes.map((n) => h("li", {}, n)))));
    return wrap;
  }
  if (hand.status === "pending") {
    const edits = ui.edits.get(hand.id) ?? {};
    const pv = s.preview(hand.id, edits);
    const proposal = hand.proposal as unknown as { units?: { item_id: string | null; plan_kind: string | null; condition: Condition | null }[] } | null;
    const approvable = !!proposal?.units?.some((u) => u.plan_kind);
    wrap.append(h("div", { class: "why" }, h("span", { class: "mark", "aria-hidden": "true" }, "!"), h("span", {}, h("strong", {}, "Waiting for the officer. "), hand.reason + " The ledger is unchanged until an officer decides.")));
    if (hand.notes.length) wrap.append(h("details", { class: "facts" }, h("summary", {}, `Facts for the officer (${hand.notes.length})`), h("ul", { class: "notes" }, ...hand.notes.map((n) => h("li", {}, n)))));
    if (approvable) {
      wrap.append(h("div", { class: "will" }, h("strong", {}, "Approve will:"),
        pv.ok ? h("ul", {}, h("li", {}, pv.summary), ...pv.lines.map((l) => h("li", {}, l)), h("li", {}, "no message is sent to the chat; Undo stays available")) : h("span", {}, ` ${pv.reason}`)));
    }
    if (!officer) {
      wrap.append(officerOnly());
      return wrap;
    }
    if (approvable && ui.editing.has(hand.id)) {
      const u0 = proposal!.units![0]!;
      const several = (proposal!.units?.length ?? 0) > 1;
      const itemSel = h("select", { "data-edit": "item", "data-id": hand.id, "data-key": `edit-item-${hand.id}`, "aria-label": "Item" },
        ...(u0.item_id ? [] : [h("option", { value: "" }, "Pick the item...")]),
        ...s.catalog.map((c) => h("option", { value: c.id, selected: (edits.items?.[0] ?? u0.item_id) === c.id }, `${c.id} ${c.name}`)));
      const condSel = h("select", { "data-edit": "condition", "data-id": hand.id, "data-key": `edit-cond-${hand.id}`, "aria-label": "Condition" },
        ...(["ok", "parts_missing", "damaged", "unknown"] as Condition[]).map((c) => h("option", { value: c, selected: (edits.condition ?? u0.condition ?? "unknown") === c }, COND_WORD[c])));
      wrap.append(h("div", { class: "edit-row" },
        several ? h("span", { class: "muted" }, "This request names several items; Edit can change the condition for all of them, not the items.") : h("label", {}, "Item ", itemSel),
        proposal!.units![0]!.plan_kind === "borrow" ? null : h("label", {}, "Condition ", condSel)));
    }
    wrap.append(h("div", { class: "actions" },
      approvable ? h("button", { type: "button", class: "btn btn-primary", "data-act": "approve", "data-id": hand.id, "data-n": entryN, disabled: !pv.ok }, h("span", { "aria-hidden": "true" }, "✓ "), "Approve") : null,
      approvable ? h("button", { type: "button", class: "btn", "data-act": "edit", "data-id": hand.id, "aria-pressed": ui.editing.has(hand.id) }, h("span", { "aria-hidden": "true" }, "✎ "), "Edit") : null,
      h("button", { type: "button", class: "btn btn-danger", "data-act": "reject", "data-id": hand.id, "data-n": entryN }, h("span", { "aria-hidden": "true" }, "✕ "), "Reject")));
    return wrap;
  }
  if (hand.status === "approved") wrap.append(h("div", { class: "why done" }, h("span", { class: "mark", "aria-hidden": "true" }, "✓"), `Approved by ${hand.resolved?.by}. Ledger updated.`));
  else if (hand.status === "rejected") wrap.append(h("div", { class: "why done" }, h("span", { class: "mark", "aria-hidden": "true" }, "✕"), `Rejected by ${hand.resolved?.by}. Nothing was changed in the ledger.`));
  return wrap;
}

function undoBlock(entryN: number, actionIds: string[], undone: string[]): HTMLElement | null {
  if (actionIds.length === 0) return null;
  const todo = actionIds.filter((a) => !undone.includes(a));
  if (todo.length === 0) return h("div", { class: "why done" }, h("span", { class: "mark", "aria-hidden": "true" }, "↶"), "Undone with a compensating event; the original stays in the log.");
  if (!isOfficer()) return h("div", { class: "officer-only compact" }, h("strong", {}, "Undo: Officer only."), h("span", { class: "action-id" }, `action ${todo.join(", ")}`));
  return h("div", { class: "actions" },
    h("span", { class: "action-id" }, `action ${todo.join(", ")}`),
    h("button", { type: "button", class: "btn", "data-act": "undo", "data-n": entryN, "data-ids": todo.join(",") }, h("span", { "aria-hidden": "true" }, "↶ "), "Undo"));
}

// ------------------------------------------------------------------ timeline
function isOpen(e: MessageEntry, latestN: number): boolean {
  if (ui.opened.has(e.n)) return true;
  if (ui.closed.has(e.n)) return false;
  return e.n === latestN || ui.session.badge(e).group === "needs_review";
}

function messageCard(e: MessageEntry, latestN: number): HTMLElement {
  const s = ui.session;
  const r = e.result;
  const b = s.badge(e);
  const rows = s.rows(e);
  const open = isOpen(e, latestN) && rows.length > 0;
  const card = h("article", { class: `card card-${b.key}${open ? " is-open" : ""}`, "data-n": e.n });
  const sender = r.message.sender;
  card.append(h("button", { type: "button", class: "card-head", "data-act": "toggle", "data-n": e.n, "aria-expanded": open, "aria-label": `Message from ${sender ?? "unknown"}: ${rows.length ? "show or hide decisions" : "no decisions"}` },
    h("span", { class: "avatar", "aria-hidden": "true" }, initials(sender ?? "?")),
    h("span", { class: "who" }, nameBlock(sender), h("span", { class: "time" }, fmtStamp(r.message.timestamp, e.at))),
    badgeEl(b)));
  const full = r.message.text;
  if (full.length > 400) {
    card.append(h("p", { class: "msg" }, full.slice(0, 280) + "…"),
      h("details", { class: "long-text" }, h("summary", {}, `Long message: ${full.length} characters, stored whole. Show all`), h("pre", {}, full)));
  } else card.append(h("p", { class: "msg" }, full));
  if (open) {
    card.append(h("div", { class: "decisions" },
      h("h4", {}, `Decisions (${rows.length})`, h("span", { class: "muted" }, " · in the order the engine takes them")),
      h("ol", { class: "drows" }, ...rows.map(rowEl)), legendEl()));
  } else if (rows.length) {
    card.append(h("p", { class: "decisions-closed muted" }, `Decisions (${rows.length}): ${rows.filter((x) => x.code === "D1" || x.code === "D5").map((x) => x.value).join(" → ")}. Click the message to see all.`));
  }
  const hand = s.handoffOf(e);
  const pendingReview = r.outcome === "escalated" && hand?.status === "pending";
  if (hand && pendingReview) card.append(handoffBlock(e.n, hand));
  if (!pendingReview) card.append(h("div", { class: "outcome" }, h("span", { class: "mark", "aria-hidden": "true" }, b.mark), h("span", {}, h("strong", {}, "Ledger: "), s.ledgerLine(e))));
  if (r.reply.text) card.append(h("p", { class: "reply" }, h("span", { class: "muted" }, "Reply draft: "), r.reply.text));
  if (hand && !pendingReview) card.append(handoffBlock(e.n, hand));
  if (r.outcome === "applied") {
    const ub = undoBlock(e.n, r.actions.map((a) => a.id), s.undoneActionIds(e));
    if (ub) card.append(ub);
  } else if (r.outcome === "escalated" && hand?.status === "approved") {
    const ids = s.approvedActionIds(e);
    const ub = undoBlock(e.n, ids, s.compensated(ids));
    if (ub) card.append(ub);
  }
  const msgs = ui.notes.get(e.n);
  if (msgs) card.append(h("ul", { class: "notes result-notes", role: "status" }, ...msgs.map((m) => h("li", {}, m))));
  return card;
}

function noteCard(e: NoteEntry): HTMLElement {
  const s = ui.session;
  const hand = e.handoffId ? s.engine.queue.get(e.handoffId) : undefined;
  const card = h("article", { class: "card card-note", "data-n": e.n },
    h("div", { class: "card-head static" }, h("span", { class: "avatar", "aria-hidden": "true" }, "!"), h("span", { class: "who" }, h("strong", {}, "System note"), h("span", { class: "time" }, fmtStamp(null, e.at))), hand?.status === "pending" ? badgeEl({ key: "needs_review", label: "Needs review", mark: "!" }) : null),
    h("p", { class: "msg" }, e.text));
  if (hand) card.append(handoffBlock(e.n, hand));
  return card;
}

function renderTimeline(): void {
  const s = ui.session;
  const box = $("timeline");
  const msgEntries = s.entries.filter((e): e is MessageEntry => e.kind === "message");
  const latestN = msgEntries.length ? msgEntries[msgEntries.length - 1]!.n : -1;
  const list = [...s.entries].reverse().filter((e) => {
    if (e.kind === "note") return ui.filter === "all" || ui.filter === "needs_review";
    return ui.filter === "all" || s.badge(e).group === ui.filter;
  });
  box.replaceChildren();
  if (s.entries.length === 0) {
    box.append(h("div", { class: "empty" },
      h("h3", {}, "Nothing here yet"),
      h("p", {}, "Type a message below as a club member, in your own words (English or Hinglish), then press Send."),
      h("p", {}, "Or press Paste chat to paste a WhatsApp export. Paste chat has a Load example button if you want a quick tour.")));
  } else if (list.length === 0) {
    box.append(h("div", { class: "empty" }, h("p", {}, "No messages in this filter. Press All to see everything.")));
  } else {
    for (const e of list) box.append(e.kind === "message" ? messageCard(e, latestN) : noteCard(e));
  }
}

function renderFilters(): void {
  const c = ui.session.groupCounts();
  const defs: [BadgeGroup | "all", string][] = [["all", "All"], ["needs_review", "Needs review"], ["applied", "Applied"], ["refused", "Refused"], ["other", "Other"]];
  $("filters").replaceChildren(...defs.map(([k, label]) => h("button", { type: "button", class: "filter", "data-act": "filter", "data-filter": k, "aria-pressed": ui.filter === k }, `${label} (${c[k]})`)));
  const n = ui.session.approvalsWaiting();
  const hd = $("review-heading");
  hd.replaceChildren(h("span", { class: "review-label" }, "Needs review"), h("span", { class: "review-count" }, n), h("span", { "aria-hidden": "true" }, "›"));
  hd.setAttribute("aria-label", `Needs review: ${n} waiting for the officer. Show them.`);
  hd.dataset.zero = n === 0 ? "1" : "0";
}

// ------------------------------------------------------------------ left, right
function renderLeft(): void {
  const s = ui.session;
  const name = actingName();
  $("acting").replaceChildren(
    h("p", {}, h("span", { class: "k" }, "Club: "), "Tech Club"),
    h("p", {}, h("span", { class: "k" }, "Acting as: "), name ? nameBlock(name, false) : "–"),
    h("p", {}, h("span", { class: "k" }, "Role: "), h("strong", {}, ROLE_WORD[actingRole()]), isOfficer() ? h("span", { class: "muted" }, " (can approve, edit, reject, undo)") : h("span", { class: "muted" }, " (cannot approve)")));
  const list = $("roster");
  list.replaceChildren(...s.roster.map((r) =>
    h("li", {}, h("button", { type: "button", class: "person", "data-act": "pick", "data-name": r.name, "aria-pressed": ui.postAs === r.name },
      h("span", { class: "avatar small", "aria-hidden": "true" }, initials(r.name)),
      h("span", { class: "person-text" }, h("span", { class: "person-name" }, r.name, r.phone_suffix ? h("span", { class: "last4" }, `…${r.phone_suffix}`) : null), h("span", { class: "person-role" }, r.role === "officer" ? "★ " : "", ROLE_WORD[r.role]))))));
  $("roster-count").textContent = `(${s.roster.length})`;
}

function renderRight(): void {
  const s = ui.session;
  const inv = s.inventory();
  const counts = new Map<ItemStatus, number>();
  for (const i of inv) counts.set(i.status, (counts.get(i.status) ?? 0) + 1);
  const last = s.lastUpdated();
  $("inv-meta").textContent = `${inv.length} items · ${last ? `last ledger change ${fmtClock(last)}` : "no ledger changes yet"}`;
  $("band").replaceChildren(...STATUS_ORDER.map((st) => h("button", { type: "button", class: `band-item st-${st}`, "data-act": "status-filter", "data-status": st, "aria-pressed": ui.statusFilter === st, "aria-label": `${STATUS_WORD[st]}: ${counts.get(st) ?? 0}. Filter the list.` },
    h("span", { class: "band-num" }, counts.get(st) ?? 0), h("span", { class: "band-label" }, h("span", { class: "mark", "aria-hidden": "true" }, STATUS_MARK[st]), STATUS_WORD[st]))));
  const shown = inv.filter((i) => !ui.statusFilter || i.status === ui.statusFilter);
  $("items").replaceChildren(...shown.map((i) =>
    h("li", { class: `item item-${i.status}${i.reviewPending ? " has-review" : ""}` },
      h("div", { class: "item-main" },
        h("div", { class: "item-name" }, h("strong", {}, i.name), h("span", { class: "item-id" }, i.id)),
        i.holder ? h("div", { class: "item-line" }, `To: ${i.holder}`, h("span", { class: "last4" }, s.last4(i.holder) ? `…${s.last4(i.holder)}` : "")) : null,
        i.note ? h("div", { class: "item-line" }, `Note: "${i.note}"`) : null,
        i.reviewPending ? h("div", { class: "item-line review" }, h("span", { class: "mark", "aria-hidden": "true" }, "!"), "Review pending: an officer has to decide") : null),
      h("span", { class: `chip st-${i.status}` }, h("span", { class: "mark", "aria-hidden": "true" }, STATUS_MARK[i.status]), STATUS_WORD[i.status]))));
  if (shown.length === 0) $("items").append(h("li", { class: "empty" }, "No items in this state."));
}

function renderComposer(): void {
  const s = ui.session;
  const sel = $("post-as") as HTMLSelectElement;
  sel.replaceChildren(...s.roster.map((r) => h("option", { value: r.name, selected: ui.postAs === r.name }, `${r.name}${r.phone_suffix ? ` …${r.phone_suffix}` : ""} (${ROLE_WORD[r.role]})`)),
    h("option", { value: OTHER, selected: ui.postAs === OTHER }, "Someone not on the roster..."));
  sel.value = ui.postAs;
  const other = $("other-name") as HTMLInputElement;
  other.hidden = ui.postAs !== OTHER;
  if (document.activeElement !== other) other.value = ui.otherName;
}

// ------------------------------------------------------------------ activity and views
function eventLines(): HTMLElement[] {
  return [...ui.session.ledgerEvents()].reverse().map((ev) => {
    const changes = ev.changes.map((c) => {
      const b = c.before as { status?: string; holder?: string | null; returned_at?: string | null } | null;
      const a = c.after as { status?: string; holder?: string | null; returned_at?: string | null } | null;
      if (c.entity.startsWith("item:")) return `${c.entity} v${c.version_before}→v${c.version_after}: ${b?.status ?? "–"} → ${a?.status ?? "–"}${a?.holder ? ` (holder ${a.holder})` : ""}`;
      return `${c.entity} v${c.version_before}→v${c.version_after}: ${b === null ? "opened" : a && a.returned_at ? "closed" : "changed"}`;
    });
    return h("li", { class: "ev" },
      h("div", {}, h("span", { class: `kind ${ev.type === "compensation" ? "kind-undo" : "kind-action"}` }, ev.type === "compensation" ? "UNDO" : "ACTION"), h("code", {}, ev.id), ` by ${ev.actor} at ${fmtClock(ev.at)}`),
      h("div", {}, ev.summary),
      h("ul", { class: "notes" }, ...changes.map((c) => h("li", {}, c)), ev.source ? h("li", {}, `quoted span: "${ev.source.quote}"`) : null),
      h("details", {}, h("summary", {}, "Raw event"), h("pre", {}, JSON.stringify(ev, null, 2))));
  });
}

function renderActivity(): void {
  const s = ui.session;
  $("activity-list").replaceChildren(...[...s.activity].reverse().map((a) => h("li", { class: `act act-${a.kind}` },
    h("span", { class: "act-time" }, fmtClock(a.at)), h("span", { class: "act-kind" }, a.kind), h("span", { class: "act-text" }, a.text, a.ids.length ? h("code", {}, a.ids.join(" ")) : null))));
  if (s.activity.length === 0) $("activity-list").append(h("li", { class: "empty" }, "Nothing has happened yet."));
  const evs = eventLines();
  $("event-list").replaceChildren(...evs);
  if (evs.length === 0) $("event-list").append(h("li", { class: "empty" }, "The ledger has no events yet. Applied loans and returns will appear here, append-only."));
}

function renderChrome(): void {
  document.body.dataset.view = ui.view;
  document.body.dataset.pane = ui.pane;
  for (const b of document.querySelectorAll<HTMLElement>("[data-nav]")) {
    const [v, p] = b.dataset["nav"]!.split(":") as [View, Pane | undefined];
    const on = v === ui.view && (v !== "main" || !p || p === ui.pane);
    b.setAttribute("aria-current", on ? "page" : "false");
  }
  $("view-main").hidden = ui.view !== "main";
  $("view-activity").hidden = ui.view !== "activity";
  $("view-how").hidden = ui.view !== "how";
  $("start").hidden = hideStart;
  const reset = $("reset");
  reset.textContent = ui.resetArmed ? "Click again to clear" : "Reset";
  reset.dataset.armed = ui.resetArmed ? "1" : "0";
}

let hideStart = false;

function render(): void {
  renderChrome();
  renderLeft();
  renderFilters();
  renderTimeline();
  renderRight();
  renderComposer();
  if (ui.view === "activity") renderActivity();
  if (ui.focusKey) {
    const el = document.querySelector<HTMLElement>(`[data-key="${ui.focusKey}"]`);
    el?.focus();
    ui.focusKey = null;
  }
}

// ------------------------------------------------------------------ sending
function summaryOf(res: Awaited<ReturnType<Session["send"]>>): string {
  const tally = new Map<string, number>();
  for (const e of res.entries) {
    const l = ui.session.badge(e).label;
    tally.set(l, (tally.get(l) ?? 0) + 1);
  }
  const parts = [...tally].map(([k, v]) => `${v} ${k.toLowerCase()}`).join(", ");
  let t = `Processed ${res.entries.length} message${res.entries.length === 1 ? "" : "s"}: ${parts || "none"}.`;
  if (res.skippedSystemLines) t += ` Skipped ${res.skippedSystemLines} system line${res.skippedSystemLines === 1 ? "" : "s"}.`;
  if (res.skippedContextLines) t += ` Left out ${res.skippedContextLines} quoted or forwarded-label line${res.skippedContextLines === 1 ? "" : "s"} (context, not a request).`;
  if (res.addedMembers.length) t += ` Added to the roster as members: ${res.addedMembers.join(", ")}.`;
  if (res.lookalikesNotAdded.length) t += ` Not added (look-alike of a roster name, so it gets no rights): ${res.lookalikesNotAdded.join(", ")}.`;
  return t;
}

async function sendText(text: string, o: { addUnknown: boolean; fromPaste: boolean }): Promise<boolean> {
  if (!text.trim()) {
    say("Type a message first.", "error");
    return false;
  }
  const name = actingName();
  if (!name) {
    say('Pick who is posting: choose a name in "Post as", or type a name for someone not on the roster.', "error");
    return false;
  }
  const res = await ui.session.send(name, text, { stamp: localStamp(), addUnknown: o.addUnknown });
  if (res.entries.length === 0) {
    say("No messages found in that text. A pasted export needs lines like [28/11/26, 10:12] Name: text.", "error");
    return false;
  }
  say(summaryOf(res));
  ui.view = "main";
  ui.pane = "timeline";
  render();
  $("timeline").scrollTop = 0;
  if (document.body.dataset.layout !== "wide") window.scrollTo({ top: 0 });
  return true;
}

// ------------------------------------------------------------------ events
async function onAction(target: HTMLElement): Promise<void> {
  const act = target.dataset["act"];
  const s = ui.session;
  switch (act) {
    case "toggle": {
      const n = Number(target.dataset["n"]);
      const e = s.entries.find((x) => x.n === n);
      if (!e || e.kind !== "message") return;
      const msgs = s.entries.filter((x) => x.kind === "message");
      const latestN = msgs[msgs.length - 1]!.n;
      const open = isOpen(e, latestN);
      if (open) {
        ui.opened.delete(n);
        ui.closed.add(n);
      } else {
        ui.closed.delete(n);
        ui.opened.add(n);
      }
      break;
    }
    case "filter":
      ui.filter = target.dataset["filter"] as BadgeGroup | "all";
      break;
    case "status-filter": {
      const st = target.dataset["status"] as ItemStatus;
      ui.statusFilter = ui.statusFilter === st ? null : st;
      break;
    }
    case "pick":
      ui.postAs = target.dataset["name"]!;
      break;
    case "act-officer": {
      const o = s.firstOfficer();
      if (o) ui.postAs = o.name;
      break;
    }
    case "edit": {
      const id = target.dataset["id"]!;
      if (ui.editing.has(id)) ui.editing.delete(id);
      else ui.editing.add(id);
      break;
    }
    case "approve": {
      const id = target.dataset["id"]!;
      const n = Number(target.dataset["n"]);
      const res = await s.approve(id, actingName() ?? "", ui.edits.get(id) ?? {});
      ui.notes.set(n, res.ok ? [`Approved. ${res.events.map((e) => e.summary).join("; ")}`] : [`Not approved: ${res.reason}`]);
      ui.editing.delete(id);
      break;
    }
    case "reject": {
      const id = target.dataset["id"]!;
      const n = Number(target.dataset["n"]);
      const res = s.reject(id, actingName() ?? "");
      ui.notes.set(n, res.ok ? ["Rejected. Nothing was changed in the ledger."] : [`Not rejected: ${res.reason}`]);
      break;
    }
    case "undo": {
      const n = Number(target.dataset["n"]);
      const out = await s.undo((target.dataset["ids"] ?? "").split(",").filter(Boolean), actingName() ?? "");
      ui.notes.set(n, out.lines);
      break;
    }
    default:
      return;
  }
  render();
}

function wire(): void {
  document.addEventListener("click", (ev) => {
    const t = (ev.target as HTMLElement).closest<HTMLElement>("[data-act]");
    if (t) void onAction(t);
    const nav = (ev.target as HTMLElement).closest<HTMLElement>("[data-nav]");
    if (nav) {
      const [v, p] = nav.dataset["nav"]!.split(":") as [View, Pane | undefined];
      ui.view = v;
      if (p) ui.pane = p;
      render();
      window.scrollTo({ top: 0 });
    }
  });
  $("review-heading").addEventListener("click", () => {
    ui.filter = ui.session.approvalsWaiting() > 0 ? "needs_review" : "all";
    ui.pane = "timeline";
    render();
    $("timeline").scrollTop = 0;
  });
  $("hide-start").addEventListener("click", () => {
    hideStart = true;
    render();
  });
  $("post-as").addEventListener("change", (ev) => {
    ui.postAs = (ev.target as HTMLSelectElement).value;
    render();
    if (ui.postAs === OTHER) $("other-name").focus();
  });
  $("other-name").addEventListener("input", (ev) => {
    ui.otherName = (ev.target as HTMLInputElement).value;
    renderLeft();
  });
  document.addEventListener("change", (ev) => {
    const t = ev.target as HTMLElement;
    const kind = t.dataset["edit"];
    if (!kind) return;
    const id = t.dataset["id"]!;
    const cur = { ...(ui.edits.get(id) ?? {}) };
    const v = (t as HTMLSelectElement).value;
    if (kind === "item") cur.items = v ? [v] : undefined;
    else cur.condition = v as Condition;
    ui.edits.set(id, cur);
    ui.focusKey = t.dataset["key"] ?? null;
    render();
  });
  const form = $("composer") as HTMLFormElement;
  const box = $("message") as HTMLTextAreaElement;
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (await sendText(box.value, { addUnknown: false, fromPaste: false })) box.value = "";
  });
  box.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      form.requestSubmit();
    }
  });

  // paste dialog
  const dlg = $("paste") as HTMLDialogElement;
  const pt = $("paste-text") as HTMLTextAreaElement;
  $("open-paste").addEventListener("click", () => {
    $("paste-error").textContent = "";
    dlg.showModal();
    pt.focus();
  });
  $("paste-cancel").addEventListener("click", () => dlg.close());
  $("load-example").addEventListener("click", () => {
    pt.value = EXAMPLE_CHAT;
    pt.focus();
  });
  $("paste-run").addEventListener("click", async () => {
    const ok = await sendText(pt.value, { addUnknown: ($("add-unknown") as HTMLInputElement).checked, fromPaste: true });
    if (ok) {
      pt.value = "";
      dlg.close();
    } else {
      $("paste-error").textContent = $("status").textContent ?? "";
    }
  });
  $("world-apply").addEventListener("click", async () => {
    const r = parseWorld(($("world-catalog") as HTMLTextAreaElement).value, ($("world-roster") as HTMLTextAreaElement).value);
    if (!r.ok) {
      $("world-error").textContent = r.error;
      return;
    }
    $("world-error").textContent = "";
    await resetAll(r.world);
    ui.session.noteWorld("Custom roster and catalog loaded");
    say(`Loaded your roster (${r.world.roster.length} people) and catalog (${r.world.catalog.length} items). The page was reset.`);
    dlg.close();
    render();
  });

  // reset and export
  $("reset").addEventListener("click", async () => {
    if (!ui.resetArmed) {
      ui.resetArmed = true;
      render();
      setTimeout(() => {
        if (ui.resetArmed) {
          ui.resetArmed = false;
          renderChrome();
        }
      }, 4000);
      return;
    }
    await resetAll(DEFAULT_WORLD);
    say("Cleared. The ledger is back to the starting catalog.");
    render();
  });
  $("export").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(ui.session.exportData(), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = h("a", { href: url, download: "gear-ledger-export.json" });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    say("Exported the in-browser ledger as gear-ledger-export.json. Nothing was sent anywhere.");
  });
  const mq = window.matchMedia("(min-width: 960px)");
  const setLayout = () => (document.body.dataset.layout = mq.matches ? "wide" : "narrow");
  setLayout();
  mq.addEventListener("change", setLayout);
}

async function resetAll(world: typeof DEFAULT_WORLD): Promise<void> {
  const s = await freshSession(world);
  ui = { ...ui, session: s, filter: "all", statusFilter: null, opened: new Set(), closed: new Set(), editing: new Set(), edits: new Map(), notes: new Map(), resetArmed: false, view: "main", pane: "timeline", postAs: s.roster.find((r) => r.role === "member")?.name ?? s.roster[0]!.name, otherName: "Visitor" };
  ($("world-catalog") as HTMLTextAreaElement).value = JSON.stringify(world.catalog, null, 2);
  ($("world-roster") as HTMLTextAreaElement).value = JSON.stringify(world.roster, null, 2);
}

async function main(): Promise<void> {
  const session = await freshSession();
  ui = { session, view: "main", pane: "timeline", postAs: "", otherName: "Visitor", filter: "all", statusFilter: null, opened: new Set(), closed: new Set(), editing: new Set(), edits: new Map(), notes: new Map(), resetArmed: false, focusKey: null };
  await resetAll(DEFAULT_WORLD);
  ui.postAs = ui.session.roster.find((r) => r.name === "Rahul S")?.name ?? ui.postAs;
  wire();
  render();
}

main().catch((err) => {
  const el = document.getElementById("status");
  if (el) el.textContent = `The page could not start: ${err instanceof Error ? err.message : String(err)}`;
  throw err;
});
