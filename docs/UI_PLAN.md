# UI plan: Gear Ledger demo page (static, GitHub Pages)

Written before the page was built. Skeleton = the chosen sample `web/reference/A1_desktop.png` / `A1_mobile.png` (chat timeline with a decision card per message). The page runs the real engine (`src/lendledger/engine.ts`) in the browser: no server, no key, no network call, LLM worker off. Colours come only from the variables in `web/palette.css`.

What a judge must be able to do in the first minute: type or paste their own chat lines, see what was decided and why, see the ledger change (or not), see a hand-off to the officer, and see the page fail honestly (refuse / ask / escalate) instead of guessing.

## Areas

| # | Area | Contents | Fields used (from the engine) | What can be pressed | Member vs officer | Mobile (390 px) |
|---|---|---|---|---|---|---|
| 1 | Top bar | Name "Gear Ledger", subtitle, nav (Ledger / Activity / How it decides), Export ledger JSON, Reset | none | nav, Export, Reset (two clicks: first arms it) | same for all | Brand + Export + Reset on one row; the nav becomes the tab bar under it |
| 2 | Start strip | "Start here: Paste a group chat export or type a message as a club member." and "Nothing leaves your browser. No account, no keys. Writes to a real GitHub ledger happen only from the CLI with the owner's token." Hide button | none | Hide | same | full width, wraps |
| 3 | Left: club and roster | "Club: Tech Club", "Acting as: <name> · Role: <role>"; roster list: initials, name, role, last 4 digits of the number (tells Rahul S from Rahul Sharma) | `roster[].name/role/phone_suffix` | click a name = set "Post as" to that person | Role line shows the acting person's role | Tab "Roster": chips list (name, role, ...last4) |
| 4 | Needs review heading | "Needs review · N" large count; click filters the timeline | `queue.approvalsWaiting()` (info flags are not counted) | click | same | on top of the Timeline tab |
| 5 | Timeline header | Filters: All / Needs review / Applied / Refused / Other, each with a count (counts add up to All) | `outcome` + hand-off status | filter buttons | same | wraps into two lines |
| 6 | Timeline card (one per message, newest first) | Avatar, name + last 4, time, message text (plain text, never HTML); status badge with a mark: `! Needs review`, `✓ Applied`, `✕ Refused`, `? Asked sender`, `i Answered`, `– No ledger change`, `= Duplicate`, `✓ Approved`, `✕ Rejected`, `✕ Not recorded`; "Decisions (5)" table, D1 to D5 in order: label, value, kind tag (RULE / MATCHER / LLM), confidence number + bar, reason; legend line; outcome line ("Ledger unchanged" or the action summary and id); reply draft | `ProcessResult.decisions` (kind, confidence, output, inputs.quotes, inputs.facts, policy_row), `outcome`, `reply`, `actions`, `handoff` | click a card to open or close its decisions (latest card and every Needs review card open by default) | same | same card, table rows wrap: label + value on the first line, tag + number + bar on the second, reason under it |
| 6a | Officer footer, escalated card | "Approve will: ..." (what the ledger would change, computed by the real planners without writing), then `Approve` / `Edit` / `Reject` | `handoff.proposal`, `plan.ts` planners (read only) | Approve, Edit (pick item and condition; "Approve will" updates), Reject | **officer**: three buttons. **member / guest / not on roster**: no buttons; the text "Officer only" and a one-click "Act as officer" | buttons full width, stacked in a row of three |
| 6b | Officer footer, applied card | action id, `Undo` | `actions[]`, ledger compensation events | Undo (refused with a diff if the item moved on) | officer: Undo. others: "Officer only" | same |
| 6c | Info flag (refused text) | "Info for the officer, needs no approval", the notes (override phrase quoted, unmatched name, look-alike name) | `handoff[kind=info].notes` | none | visible to everyone | same |
| 7 | Right: inventory | Heading, "N items", band of counts per state (Available / On loan / Needs inspection / Needs repair / Missing), each with a mark and a number; item cards: name, id, holder, note ("review pending" if an approval waits), status chip with mark | `engine.snapshot()`, `queue` | band buttons filter the list | same | Tab "Inventory": the band, then a one-column list |
| 8 | Bottom: composer | "Post as" select (roster, plus "Someone not on the roster..." with a name box), "Paste chat" button, message box, Send. Enter sends; Shift+Enter is a new line | `roster` | Send, Paste chat | the selected person is the sender; officers can also approve | pinned under the timeline; select and Paste chat on one row |
| 9 | Paste chat panel | Text area; "Load example" (one example chat); "Add unknown senders to the roster as members" (on by default for pasted chats, never for look-alikes of a roster name); `Use your own roster and catalog` (JSON, validated); Run | `parseExport` | Load example, Run, Cancel | same | full-screen panel |
| 10 | Activity view | Every step in order (message processed, approved, rejected, undone, refused undo) with the action or hand-off id; the append-only ledger events with before/after of each entity; Export ledger JSON | `ledger.allEvents()`, own activity list | Export | undo and approve appear here too | single column |
| 11 | How it decides view | The five decisions with their kind, the legend, the limits (LLM off, thresholds, refuse versus escalate), and what is not covered | text only | none | same | single column |

## Rules for the whole page

- Every status carries a word and a mark (`✓ ✕ ! ? i = –`), never colour alone. Kind tags are the words RULE / MATCHER / LLM.
- Kind is the real kind from the decision record. With the LLM off the tag LLM never appears; the legend says so.
- Approve / Edit / Reject / Undo exist only for an acting officer. For everyone else the page says "Officer only". The engine checks the exact roster name as well, so the page and the engine agree.
- Chat text is put on the page as text (`textContent`), never as HTML.
- No external font, script or request. All paths are relative (`./app.js`).
- Typed messages carry the current minute as their time, so an identical line sent later is a new message and the same line sent twice in a minute is a duplicate (shown as `= Duplicate`, nothing written).
- Reset empties the page state; nothing is stored in the browser between visits.

## Fixes from the first-sight test (`FIRST_SIGHT_A_20261128.md`)

| Finding | Where it is fixed |
|---|---|
| (a) Approve gives no idea what changes | area 6a, "Approve will: ..." beside the button |
| (b) Approve looks pressable for a member | area 6a/6b, buttons only for an acting officer, otherwise "Officer only" |
| (c) No legend for RULE / MATCHER / LLM and confidence | area 6, one legend line under each decisions table |
| (d) Rahul S and Rahul Sharma look the same | areas 3, 6, 8: last 4 digits next to every name |
| (e) Kinds shown as LLM in the sample | area 6: kind comes from the decision record; LLM is off |

## As built (differences from the plan above)

- The sample's top tabs "Ledger / Messages / Roster" and the "View ledger" button were not built as such: tabs that do nothing would mislead. The top bar has Ledger, Activity and How it decides; on a phone the tab bar is Timeline / Inventory / Roster / Activity / How it decides.
- The roster is a column on a desktop and its own tab on a phone (the sample repeated it as chips under the composer).
- The sample showed 4 people and 6 items; the page uses the owner's starter catalog (12 items) and roster (8 people).
- Added: a "Use your own roster and catalog (JSON)" box inside Paste chat, so a judge's own names and items can be tried, and an "Other" filter so the counts add up to All.
- The status line ("Processed 8 messages: ...") sits above the timeline, not under the composer.
- A long message (over 400 characters) is shown as its first 280 characters with a "Show all" fold; it is still stored whole.
- On an applied card a non-officer sees one short line "Undo: Officer only" instead of the full block; the full "Officer only" block with the "Act as ..." button is kept for cards waiting for review.
