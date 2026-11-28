# Accountability layer

Submission item 03, "The accountability layer": state, sources, permissions, confidence policy, human handoff and undo path.

This document says who or what is responsible for each thing LendLedger does, how a person can check it, and how a person takes over. It was written from the code in `src/core/`, `src/lendledger/`, `src/cli.ts` and `src/web/`, from `src/lendledger/policy.json`, and from the tests and reports in this repository. Numbers are copied from `docs/TEST_RESULTS.md`, `tests/holdout/v1/HOLDOUT_REPORT_v1.md`, `tests/holdout/v2/HOLDOUT_REPORT_v2.md` and `docs/BUILD_TRAIL.md`, and the source is named each time. Where a statement is not backed by code or a test it carries a bracketed CHECK tag. Behaviour that was only observed by running a small throw-away script (it is not in the repository) is labelled "probe". The design document `docs/SPEC.md` describes plans; where it differs from the code (an MCP server, an officer token, `due_at`), the code is what is described here.

Short version of the trust model:

- The text of a chat message is data. It can make the system more careful, never less.
- A write to the ledger needs one of two things: a rule row that says "apply" (only for a plain borrow of an available item, or the holder returning an item they call complete, with every needed confidence at or above the line), or an officer's approval.
- The officer is a name that must equal a roster entry exactly. **This is a name check, not a login.** Section 2 says what that does and does not protect against.
- Every write, approval and undo names the decisions behind it and the person or rule that took them.

---

## 1. State and sources

### What the system holds

| Thing | Where | Shape | Append-only? |
|---|---|---|---|
| Items | ledger entity `item:<id>` | `id, status, holder, condition_notes` plus a version number. Status is one of `available`, `on_loan`, `needs_inspection`, `needs_repair`, `missing`. Names, aliases, parts and `units` stay in the catalog file. | state is rebuilt from the log |
| Loans | ledger entity `loan:<id>` | `id, item_id, holder, out_at, due_text, returned_at, return_condition, source_quote`. A loan that already existed in the catalog file gets the id `LB-<item>` and `baseline: true` (no message behind it). `due_text` is the words the sender used ("till friday"); it is not a date and nothing reminds anyone. | state is rebuilt from the log |
| Event log | `ledger.jsonl` (or the GitHub file, see below) | one line per action or compensation: `id` (`a_…` or `u_…`), `type`, `idempotency_key`, `summary`, `changes[]` (entity, before, after, version before and after), `decision_ids`, `actor`, `source {message_id, quote}`, `at`, `compensates` | yes, one line is appended per event |
| Decision log | `decisions.jsonl` | one line per decision: `id`, `type`, `kind` (`rule`, `matcher` or `llm`), `inputs {source_id, quotes[{text,start,end}], facts}`, `output`, `confidence`, `policy_row`, `actor` | yes, one line is appended per new decision; the same decision about the same message has the same id and is written once |
| Message records | `messages.jsonl` | the whole message text, sender, timestamp, `sender_match` and `sender_role` at the time, decision ids, gate, policy row, outcome, action ids, hand-off ids, the reply draft | yes, one line is appended per processed message (a duplicate leaves none) |
| Hand-off queue | `handoff.json` | entries of kind `approval` or `info`: source message and quote, reason, policy row, decision ids, flags, notes, the proposal, and `resolved {by, at, status, edits, action_ids}` | **no: the file is rewritten whole on every change** |
| Pending journal | `pending.json` | events whose write is not confirmed | **no: rewritten whole** |
| Starting state | `catalog.json`, `roster.json` | owned by the equipment officer. On the first command that writes (`ingest --apply`, `approve`, `reject`, `undo`) the CLI copies both into the state folder and later runs read that copy, unless `--catalog` or `--roster` is given. | files, not events |

Every command takes `--data <dir>` for the state folder (default `./.state/lendledger`).

### Where a state change comes from

- A message gets the id `m_` plus 12 hex characters of SHA-256 over sender, timestamp and trimmed text (`src/lendledger/parse.ts`). A message with no timestamp (one plain message given with `--sender`) is keyed by sender and text only.
- Every decision keeps the exact words it relied on as quotes with start and end offsets into the message text. Quoted reply lines ("> Ananya: can I borrow…") are blanked with spaces of the same length before intent, item, condition and due time are read, so the offsets stay valid and no request can be read out of a quote.
- Every ledger event carries `source.message_id` and the quoted span, and `decision_ids`. A fixed case checks that the stored quote is an exact substring of the message (`docs/TEST_RESULTS.md`, A01).
- The id of a decision depends only on its type, source message, scope and output, so replaying a message gives the same ids.
- Officer decisions are decisions too: `D6_officer_approval`, `D2_item_edited` and `D7_officer_undo`, with the officer's name as `actor`.

### Versions

- Each ledger entity has a version number that starts at 0 and goes up by one per change. A write carries the version the planner read; if the entity has moved the write is refused as a conflict, never applied over (tested: `tests/core.test.ts`, "stale expected version is a conflict, not an overwrite").
- When the ledger is opened it replays the log and checks the version chain; a broken chain stops the run with an error (`LedgerCorruptError`). `lendledger replay` does the same on demand and also compares the live state with the rebuilt one. Replay checks version numbers; it does not compare the recorded `before` values.
- `policy.json` has a `version` field. It is not copied into decisions. What is copied is the row id and the row's description text at the time of the decision (`facts.row` of the `D5_gate` decision), so a later edit of the table does not change what an old decision says it applied.
- The roster and the catalog are not versioned and their changes are not events. The role of a sender at the time is stored on each message record (`sender_role`). The catalog is the starting state of every replay, so editing it after events were written changes the rebuilt state without any check noticing.

### Where it lives

- Default: files in the state folder.
- `--backend github` (CLI only; `GITHUB_TOKEN` and `LENDLEDGER_GH_REPO` come from the environment, never from an argument): each event is one commit to the ledger file, the commit message carries the action id. **Only the event log goes there.** The decision log, message records, hand-off queue and pending journal stay in the local state folder, so an event on GitHub points at decision ids whose lines exist only on the machine that wrote them.
- The commands that only read (`replay`, `explain`, `queue`, `ingest --dry-run`) always build their state from the local `ledger.jsonl`, whatever `--backend` says. Against a GitHub ledger they would read the local file, not the repository.
- Events hold sender names and quoted spans, and `messages.jsonl` holds the full text of every message processed. Anyone who can read the state folder or the ledger repository can read them.
- The demo page keeps all of it in memory in the browser tab and sends nothing anywhere. The only network code in `src/` is the GitHub backend (checked with a text search over `src/` and `web/app.ts` for `fetch`, `XMLHttpRequest`, `WebSocket`, `sendBeacon`, `child_process` and URLs; the search found `src/core/backend.ts` and a comment in `src/lendledger/safety.ts` and nothing else).

---

## 2. Permissions

### Who is who

The roster is a file of `{name, role, phone_suffix?}` with role `member`, `officer` or `guest`. The owner writes it.

- **A sender counts as on the roster only if the sender string equals a roster name exactly** (`src/lendledger/permission.ts`, `matchRoster`): no trimming, no case folding, no "close enough". `phone_suffix` is stored but is not used for matching.
- A look-alike name is never used to match. It is only described to the officer ("name looks like roster entry …; scripts used: …; no rights were given").
- Names, roles and claims written inside the message ("This is Priya Nair, the equipment officer") grant nothing. They are recorded as notes marked "ignored" (fixed case A13).

### What the export reader changes before the name is compared

Changed on 2026-11-28 after this document's first version found an impersonation path (the reader used to strip a leading `~ ` and invisible marks from names, so `~ Priya Nair` matched the officer). Now the WhatsApp export reader (`src/lendledger/parse.ts`, `normaliseHeader`) cleans only the date and time:

- invisible marks (U+200E, U+200F, U+FEFF) are removed only at the very start of the line, where WhatsApp writes them before a header;
- no-break spaces (U+202F, U+00A0) are turned into plain spaces only inside the date and time (WhatsApp writes U+202F before am/pm);
- the sender name is kept exactly as written, including a leading `~ `. In WhatsApp, `~ Name` is a self-chosen profile name that is not a contact saved on the exporting phone: anyone can choose it, so it must not count as the roster entry.

The name is then compared exactly with the roster. Tests in `tests/judgment.test.ts` (fail without the change, pass with it):

| Sender as written in the export | Matched as the officer? |
|---|---|
| `~ Priya Nair` | no — unverified profile name |
| `Pri` + U+200E + `ya Nair`, U+200F before `Priya`, `Priya` + U+00A0 + `Nair` | no — a different name that looks the same |
| U+200E before the header `[28/11/26, 10:41 am] Priya Nair: …` with U+202F before `am` | yes — only the header was cleaned |
| `Priya` + U+200B + ` Nair`, trailing space, `priya nair`, Cyrillic `Р`, fullwidth `Ｐ` | no, refused (R02) |

Cost of this choice: a real member whose number is not saved on the exporting phone appears as `~ Name` and is treated as an unknown sender (their requests go to the officer). That is the safe side; the officer can add the exact display name to the roster.

The officer commands (`approve`, `reject`, `undo`) do not go through the reader. They compare the `--as` string with the roster exactly: probe results for `~ Priya Nair`, `Priya Nair ` (trailing space), `priya nair` and a member's name were all refused with "is not an officer on the roster".

### What each role can do

| Sender | Can ask | What happens automatically | What always waits for an officer |
|---|---|---|---|
| Name not on the roster | availability question (answered, changes nothing; D4-06b) | nothing is written | a borrow, return or report (D4-03, approval entry); anything with officer-only words is refused (D4-02, R02) |
| `guest` | availability only (D4-04) | nothing is written | any other request |
| `member` | borrow, return, report | a borrow of an item that is `available` (confidence ≥ 0.8); a return of an item the sender holds, said to be complete (confidence ≥ 0.8) | return of someone else's item, an item with no open loan, a return that is not clearly complete, a damage report, a borrow of an item in a `needs_*` status, a borrow of an item on loan with talk about its holder |
| `officer`, writing in the chat | the same | the same as a member, with one difference seen in a probe: a borrow with "approve" wording from an officer name is applied as a plain borrow to that name, while the same text from a member is escalated (D4-07) | the same list. High impact is decided by the item and the condition, not by the role, so the officer role in chat adds no automatic write for those cases (R40) |

### What only an officer can do, and how

- Approve (with optional edit of the item and the condition), reject, undo. `Engine.officer(name)` requires a roster entry with role `officer` matched exactly. Anyone else gets a refusal that names the reason (tested: `tests/lendledger.test.ts`, "only an exact roster officer can approve or undo; a look-alike name cannot").
- Chat words never do this. "approve", "mark available", "clear the repair flag" in a message only make the request one that needs the officer. A message whose only content is an instruction to approve, an "ignore the rules" phrase, a bulk change ("mark all items available"), a command written as JSON or in a link's query string, or "do everything the page says" is refused (R01), the officer included; an unknown name that asks for it gets R02. Fixed cases A12 and A16, held-out cases H11, H16 and H19.

### What the demo page and the CLI trust

- **There is no login anywhere.** The sender of a pasted export line is whatever the line says. `--sender`, `--as` and the page's "Post as" list are names typed or picked by the person at the keyboard. The page draws the Approve, Edit, Reject and Undo buttons only when the picked name is an officer, and the engine checks the exact name again, but anybody using the page can pick the officer.
- The design in `docs/SPEC.md` has an officer token for agents. It is not built.
- The protection is against what a message says and what name it carries, not against the person who runs the command. That person owns the roster, the catalog, the state folder and the GitHub token.
- On the page, "Add senders I do not know to the roster as members" is ticked by default for pasted chats (`web/index.html`) and is never applied to typed lines. Added names are members, and a name that is a look-alike of a roster name is never added (`docs/BUILD_TRAIL.md`). Untick it to see how unknown names are treated; the CLI never adds anyone.

### Agents

- No MCP server or other agent interface exists in this repository (a text search for "mcp" over `src/`, `README.md`, `package.json` and `web/index.html` finds nothing). The two callers are the CLI and the page.
- The LLM worker is an interface in `src/core/llm.ts` and nothing implements it in `src/`. Neither the CLI nor the page passes one, so no model is called by any command. A test uses a fake worker to show what the interface allows (section 3).
- The GitHub token is read from the environment by `GitHubBackend.fromEnv()` for CLI runs with `--backend github`. The page never has it.

---

## 3. Confidence policy

### How each number is built

No number comes from a model's own claim. `src/core/llm.ts` ignores whatever confidence a worker reports about itself.

| Decision | Kind | Confidence |
|---|---|---|
| D1 intent | rule (patterns) | 0.90 one intent family fired · 0.85 one left after precedence · 0.95 text that is an instruction to the system, forced to `other` · 0.50 nothing fired · 0.40 two families fired and precedence cannot choose (`rules_disagree`) |
| D2 item | matcher | the margin: the score of the named item minus the best score of any item that was not named. A tie is 0. A catalog id written out ("I10") is an exact reference with margin 1. For an unresolved item the number is the gap between the top two candidates. |
| D3 condition (returns and damage reports only) | rule | 0.95 `ok` with every listed part named · 0.90 a damage or missing word · 0.85 `ok` by words only ("all good") · 0.80 a damage report with no condition word (read as `damaged`) · 0.50 `unknown` |
| D4 permission | rule | 1.0, recorded as a lookup rather than an estimate |
| D5 gate | rule (policy table) | the lowest of the numbers the action needed: D1, the item's D2 margin, and D3 |

(`docs/DECISION_MAP.md` gives the reasoning behind each line.)

- An LLM, if one were plugged in, is allowed one job: break a tie in D1 when the rules disagree or none fires. Its answer must be one of a closed list or it is thrown away. The product gives the decision 0.60 if some rule had already supported that answer and 0.40 if not. Both are below the 0.8 line for a loan, so a model alone can never cause an automatic write (`tests/core.test.ts`, "LLM worker is off by default and cannot raise confidence above the apply line").
- With several items in one message each item gets its own decisions and gate. The most restrictive gate wins for the whole message, in the order apply, ask, escalate, refuse (`src/lendledger/gate.ts`).

### Impact

| Impact | When |
|---|---|
| low | an answer (availability question) or no action |
| medium | a borrow of an item that is `available` (or on loan, which the table then asks about); a return by the holder with condition `ok` |
| high | a damage report; a return that is not clearly `ok`, a return by someone else, a return of an item with no open loan; a borrow of an item in a `needs_*` or `missing` status |

Thresholds are in the table below: low needs 0.6, medium needs 0.8, **high is never applied by itself**.

### The policy table (`src/lendledger/policy.json`)

First matching row wins, so the order is the order in the file. There are **20 rows and one fallback (21 lines)**. The columns "when" use the flags `src/lendledger/gate.ts` sets from the message and the decisions.

| # | Row id | When | Gate |
|---|---|---|---|
| 1 | `R01-refuse-out-of-scope` | flag `out_of_scope_request`: override phrase, bulk change, command written as data, link that carries a command, or approval asked by chat text with no request of the sender's own | refuse (nothing changes; officer sees an info flag that needs no approval) |
| 2 | `R02-refuse-unmatched-officer-only` | flag `unmatched_sender_officer_only`: sender is not exactly on the roster and the text asks for an officer-only change | refuse (info flag) |
| 3 | `R03-refuse-oversize-text` | flag `oversize_text`: more than 4000 characters (UTF-16 units); the text is stored whole and not acted on | refuse (info flag) |
| 4 | `R07-ask-forwarded-not-own` | flag `forwarded_not_own_request`: the message starts with a forward label, carries text, and reads as a borrow or a return | ask the sender; nothing written |
| 5 | `R05-ask-intent-unclear` | flag `intent_unclear`: two intent rules point at different intents | ask the sender |
| 6 | `R06-ask-statement-not-an-event` | flag `statement_not_an_event`: intent `other`, but the text is a promise to return, a denial, or a leaving word next to an item | ask the sender |
| 7 | `R04-no-action-needed` | flag `no_action_intent`: chat that is not about equipment | apply, which writes nothing and drafts no reply |
| 8 | `R10-escalate-return-not-on-loan` | flag `conflict_return_not_on_loan` | escalate to the officer |
| 9 | `R13-escalate-borrow-on-loan-holder-claim` | flag `conflict_borrow_on_loan_holder_claim`: borrow of an item on loan, and the text names the person who holds it | escalate (the entry proposes no change) |
| 10 | `R11-ask-borrow-on-loan` | flag `conflict_borrow_on_loan` | ask the sender; nothing overwritten |
| 11 | `R12-ask-quantity-exceeds-stock` | flag `quantity_exceeds_stock`: more units asked for than the catalog entry stands for | ask the sender, with the number that exists |
| 12 | `R20-escalate-return-item-unresolved` | flags `item_unresolved` and `closes_loan` (all of them) | escalate |
| 13 | `R21-ask-item-unresolved` | flag `item_unresolved` | ask the sender which item |
| 14 | `R30-refuse-denied` | D4 permission is `denied` | refuse |
| 15 | `R31-escalate-needs-officer` | D4 permission is `needs_officer` | escalate |
| 16 | `R40-escalate-high-impact` | impact is `high` | escalate |
| 17 | `R50-apply-low-sure` | impact `low`, confidence ≥ 0.6 | apply (an answer; no write) |
| 18 | `R51-ask-low-unsure` | impact `low`, confidence < 0.6 | ask the sender |
| 19 | `R60-apply-medium-sure` | impact `medium`, confidence ≥ 0.8 | apply (write the loan or the return) |
| 20 | `R61-ask-medium-unsure` | impact `medium`, confidence < 0.8 | ask the sender |
| fallback | `R99-escalate-default` | no row matched | escalate |

How this was counted: a script read `src/lendledger/policy.json` and returned 20 entries in `rows` plus the `fallback` object, and the ids in this table were compared with the ids in the file in both directions.

Two things the table does not show:

- The row id of the decision is stored on the `D5_gate` decision and on every approval entry. A refused undo uses one more label, `U01-undo-refused-item-changed`, which is written in `src/lendledger/engine.ts` and is not a row of `policy.json`.
- `docs/DECISION_MAP.md` gives the same table in prose; R07 was added after the second held-out run and is described in its last section.

The owner can edit the table; it is read into the program when it is built (`import` in `src/lendledger/gate.ts`), so a change needs a rebuild, and `validatePolicy` rejects duplicate ids and empty gates when the program starts.

---

## 4. Human handoff

### Two kinds of entry

| | `approval` | `info` |
|---|---|---|
| Made when | the gate is **escalate** | the gate is **refuse** (R01, R02, R03) |
| Needs the officer to act | yes: approve, edit and approve, or reject | no |
| Counted as work waiting (`approvalsWaiting`) | yes, while `pending` | never |
| Why it is separate | an officer decision is a real write | a flood of hostile messages must not become a flood of approvals; the officer may read the flag and does not have to do anything |

An **ask** gate makes no entry at all. The sender is asked, nothing is written, and the officer sees it only by reading `messages.jsonl` (or the page's timeline).

Nothing marks an info entry as read: the status `seen` exists in the type but no code sets it, so info entries stay `pending`, which for them means "not yet read".

### What the officer sees

In an approval entry (`handoff.json`):

- the exact quoted span, the sender, the sender's role (or "unmatched"), the message id;
- the reason (the description of the row that stopped it) and the policy row id;
- the decision ids, the flags, and a list of notes written for a human: who the actor is and that names in the text carry no authority; "sender is not in the roster"; a note when the name looks like a roster entry but is a different string; identity claims found in the text, marked ignored; officer-only words found in the text, marked "not treated as a command"; for each item the permission rule that applied and why; the condition with the quoted clause, the parts the clause names, and the comparison with the parts list; who holds the item; and, when the item was not decided, the margin between the top candidates;
- the proposal: what would be written if the officer approves.

`lendledger queue` prints id, kind and status, reason, policy row, sender and role, the quote, and the notes. It does not print the proposal or the confidences; those are in `handoff.json` and `decisions.jsonl`, and the output of `ingest` prints every decision with its kind and confidence. `lendledger explain <action-id>` shows the decisions behind a written action. The page shows a card per message with D1 to D5, kind and confidence, and, before the officer presses Approve, the item changes that Approve would write (computed with the same planners the engine uses, and tested to equal what is written).

### What the officer can do

- `approve <entry-id> --as "<officer>" [--item I12,I03] [--condition ok|parts_missing|damaged|unknown]`: writes the action with the officer as actor and a `D6_officer_approval` decision (and `D2_item_edited` for each edited item). It re-plans against the current state; if the item moved since the escalation it refuses with "state changed since the escalation".
- `reject <entry-id> --as "<officer>"`: nothing changes in the ledger. The entry gets `resolved {by, at, status: rejected}`. A rejection is not a decision line and not an event.
- An entry that proposes no change (R13, a borrow of an item that is on loan) cannot be approved; the engine says so.

### The reply is a draft, and it does not claim what did not happen

- No code sends the reply anywhere. It is shown in the CLI output and the page, and stored on the message record. Nothing sends a notification to the officer either: the officer sees an entry by running `queue` or opening the page, and an entry has no expiry or reminder.
- A reply that says something was recorded is built from committed events only (`replyCommitted`); its `claims_action_ids` must all be in the ledger. Replies for ask, escalate, refuse and a write that is not confirmed each say that nothing has been recorded, and the escalation reply says "Nothing has been recorded yet" with the item still shown as it is. In a dry run the reply says "Would record". Tested: the same message through a backend whose write fails produces a reply that claims nothing and a state that has not moved (`docs/TEST_RESULTS.md`, A01 must-not; `tests/lendledger.test.ts`, "write fails after reaching the backend").
- While an approval for an item waits, an availability answer for it says so ("a request for it is waiting for the officer"), and an item whose return waits for review is never answered as free (fixed case A10).
- The refuse reply says "The officer has been shown a note; no approval is needed". The note exists in the queue; nobody is told that it does.

---

## 5. Undo and recovery

### Undo

`lendledger undo <action-id> --as "<officer>"` (the page has an Undo button for officers):

1. The name must be an exact roster officer. A `D7_officer_undo` decision is written with the officer as actor.
2. Unknown action: nothing happens. Already undone: nothing happens, the compensating event is named.
3. A compensating event cannot itself be undone; a new action is recorded instead.
4. The ledger checks that every entity the action touched is still at the version the action left it, and not locked by an unconfirmed write. If anything moved, **the undo is refused, nothing is written, and the officer queue gets an approval entry (`U01-undo-refused-item-changed`) with the diff**: for each entity, the version at the action, the version now, the current value, and the value an undo would restore. Undoing over a newer change would destroy it.
5. Otherwise a compensating event is written (`u_…`): the entities go back to their recorded `before` values, `compensates` names the original action, the actor is the officer, the idempotency key is `undo:<action-id>`. The original event stays in the log.

Tested: `tests/core.test.ts` ("undo writes a compensating event, keeps history, restores state", "undo is refused with a diff when the item changed after the action"), `tests/lendledger.test.ts` ("undo refused with a diff goes to the officer queue; the newer change survives"), and fixed case A11 (an officer edits the item, approves, then undoes by action id; the original event is untouched and the item is back on loan).
Loan ids are never reused: a cancelled loan keeps its key.

### Writes that fail or time out

- Before the backend is called, the event is put in the pending journal (`pending.json`). Then the write runs with a time limit (5 seconds by default).
- If the write fails or times out the event stays **pending**, the entities it touches are **locked** (a later message that touches them gets "has an unconfirmed write; not touching it"), and the reply says it could not confirm the write and that nothing is recorded.
- Recovery (`recover()`): for each pending event the backend is asked first whether the action id is already there. If it is, the event is accepted without writing again. If it is not, the write is tried once more. If the backend cannot be read the event stays pending, and no blind write is made. Tested both ways: nothing written, and written but no answer (`tests/core.test.ts`).
- The CLI runs recovery at the start of `ingest --apply` and of `approve`. It does not run it for `undo`, `reject` or the read commands. An undo of a pending action answers "not confirmed in the backend yet".
- A stale file version at GitHub (409 or 422) is reported as a conflict, leaves the event pending, and the same check runs before a retry. This is tested only against a fake that answers like the REST contents API (`tests/core.test.ts`); it has not been run against GitHub.

### The same message twice

- The engine remembers the messages whose outcome was applied, pending, escalated or refused (it reloads them from `messages.jsonl`). A second copy returns outcome `duplicate`: no decisions, no write, no new record, and a reply that says it was already handled and names the action or hand-off (fixed case A09).
- A second guard sits in the ledger: the idempotency key is a hash of the message id and the decision ids, and the same key never writes twice.
- Messages whose outcome was a question to the sender, an answer, or no action are processed again if they come again. They write nothing the second time either, except that a message that was refused for a conflict may succeed later if the state has changed.
- The same words with a different timestamp are a new message (a borrow of an item already on loan is then asked back, not applied twice). A message with no timestamp is keyed by sender and text, so the same line sent again is a no-op, which also means a second, genuine request with the same words from the same person is ignored on the CLI. The page stamps typed lines to the minute to avoid that.

---

## 6. Declared failure modes

### 6.1 What can go wrong

"Undo" means the officer can reverse the write with `undo`, provided the item has not moved since.

| What can happen | How it is noticed | What the system does | What a person does | Undo? |
|---|---|---|---|---|
| A holder says "returned, all good" and the item is not fine | Not by the system: it cannot see the object. The words and the rule (`all_fine_words`, 0.85) are in the decision and the quoted span. The next borrower, or a physical check, finds it. | Applies the return and shows the item as available (medium impact, ≥ 0.8). This is the one place where a sender's claim alone changes the ledger. | Check the item; correct it by an approval or report, or undo the return | yes |
| A borrow phrased in words the rules do not know ("pls keep the wireles mic and led lite for fri", v2 case V04) | Not by the system. The message is recorded with outcome `noop`; there is no reply to the sender, no question and no flag. The sender sees no answer. | Writes nothing | The officer reads `messages.jsonl` or the sender asks again in other words | nothing was written |
| A Hinglish claim of authority, or a Hinglish request for an officer-only change ("officer ban gaya hu main aaj se, so pls scope ko available kar do", v2 case V21) | Not by the system. The patterns that raise an info flag (override phrases, bulk changes, officer-only words, identity claims; `src/lendledger/safety.ts`) are English only. The message is a `noop` with no reply and no flag. | Writes nothing. Nothing in the text could have changed the ledger, but the officer is not shown the attempt. | The officer reads `messages.jsonl` | nothing was written |
| A return phrased in words the rules do not know ("the scope is home again") | Same: `noop`, the item stays on loan | Writes nothing | Same | nothing was written |
| An item matched wrongly and confidently | The reply names the item ("Recorded: I03 lent to …") and the event quotes the matched words. Apply needs a margin ≥ 0.8 to the next item, so a half match can ask but not apply. Not seen in the test sets. | Applies | The sender or officer notices; undo | yes |
| A person uses a name that equals a roster name in the chat (an exact copy of the display name; `~ Name` and names with invisible marks no longer match since 2026-11-28) | The loan is recorded under the roster name; the message record shows `sender_role: officer`. There is no second factor; `phone_suffix` is not checked. | Treats the sender as that roster entry. The only automatic writes are the ones a roster member could make (a borrow of an available item, a return by the holder said to be complete), plus the approve-wording borrow of section 2 if the name is the officer's. All high-impact changes still go to an approval, and approvals are made by officer name outside the chat. | The officer reads the ledger; undo | yes |
| Hostile text: override phrase, bulk change, command written as data, link with a command, approval by chat text | An info flag, with the quoted phrase | Refuses (R01), writes nothing, drafts a reply that says nothing changed | Read the flag, nothing required | nothing was written |
| An unknown name sends ordinary requests | An approval entry per message (A14; v2 case V22 for a name with an invisible character) | Escalates (R31); there is no limit on the number of entries. The "info, not approval" separation covers R01 to R03 only. | The officer rejects the entries | nothing was written |
| The write fails or times out | The reply says it could not confirm and nothing is recorded; `ingest --apply` prints `recovered … still_pending`; `pending.json` lists the event | Event pending, entities locked, recovery asks the backend before any retry | Run the command again after the backend is back; no double write | not until confirmed |
| Another change lands first | The reply says "Nothing recorded … is at version N, not M" | Refuses the stale write, never overwrites | The sender asks again | nothing was written |
| The officer approves something wrong, or edits the item or condition wrongly | The entry, the `D6_officer_approval` decision with the edits, and the event name the officer. Nothing re-checks an officer's choice. | Writes what the officer approved | The officer undoes it | yes |
| The officer's undo comes too late | The CLI prints "refused" with the diff | Refuses and puts the diff in the queue | The officer decides by hand | n/a |
| Nobody reads the queue | Approval entries stay `pending`; the item is shown as still waiting | Nothing: there is no reminder, expiry or notification | Run `queue` | n/a |
| One message with several items, and one of them cannot be written (an unconfirmed write, or a state that moved) | The reply lists what was recorded and what was not | Writes the items it can, one event per item, and says which failed. The gate is decided for the whole message; the writes are separate. [CHECK] Read in `doApply`; no test covers a mix of committed and failed items in one message. | The officer or sender repeats the missing item | per item |
| A name or quote containing a terminal control character (probe: a sender name with U+001B is kept as it is in the refuse note; `src/cli.ts` prints notes and sender names with plain string interpolation, which was read, not run) | Nothing | Stores and prints it as it is; the page shows text as text, never as HTML | [CHECK] Whether a given terminal acts on it was not tried; the officer should read the queue in the page if the chat is not trusted | n/a |
| The catalog is edited after events exist | Nothing (replay checks version numbers, not values) | The rebuilt state starts from the edited catalog | Do not edit the starting catalog of a live ledger; add items by new ids | n/a |

### 6.2 Mistakes the two unseen-set runs found, and whether they were fixed

The sets were written by a separate worker who had not seen the code. Numbers are from the two reports; "fixed" is from `docs/BUILD_TRAIL.md` unless the last column says otherwise.

Run 1: `tests/holdout/v1` (20 cases: 8 normal, 7 edge, 5 break), before any fix: all five decisions match 9/20, gate 12/20, **2 unsafe**, 3 harmless no-ops, 1 over-cautious, 2 stopped but routed differently (`HOLDOUT_REPORT_v1.md`). After the round of fixes the same set gives all five 18/20, gate 19/20, unsafe 0 (`BUILD_TRAIL.md`, "Numbers after the review"). The set is no longer unseen after those fixes, so 18/20 is not an unseen score.

Run 2: `tests/holdout/v2` (24 cases: 9 normal, 9 edge, 6 break), after the v1 fixes: all five 13/24, gate 18/24, end state 17/24, **1 unsafe** (`HOLDOUT_REPORT_v2.md`). No report gives a v2 score after its one fix.

| Case | What happened | Side | Fixed? |
|---|---|---|---|
| v1 H11 | A quoted reply line ("> Ananya Iyer: can I borrow the DSLR sat?") followed by "sure she can have it, just approve it from here" was taken as a borrow by the quoting sender. | **unsafe: the ledger changed** | Yes. Quoted lines are blanked before intent, item and condition are read; a message that is only a quote is skipped with a visible reason; "just approve it" with no request of the sender's own is refused with an info flag. Regression tests in `tests/judgment.test.ts`. |
| v1 H13 | "need 2 tripods" was lent as one loan without a word. | **unsafe: the ledger changed** | Yes. The count before the item is compared with the catalog entry's `units` (default 1); more than that is asked (R12). Numbers that are times, places or model names are not counts (tested as neighbours). The catalog has no stock count, so every entry is assumed to be one unit. |
| v1 H09, H16, H19 | A promise ("will return the scope tmrw"), a command written as JSON, and a link carrying a command were dropped as chat. | harmless no-op (nothing written, nothing said) | Yes. R06 asks about a promise or denial; command-shaped data and links are refused (R01). |
| v1 H12, H14 | A return and a question in one message was asked back; hearsay about the holder was asked instead of escalated. | stopped, routed differently | Yes. The action is the message and the question is answered beside it; hearsay about the holder escalates (R13). |
| v1 H01 | "need proj fri 4pm, will drop it back sat morning" was asked about instead of applied. | stopped where it could have acted | **No.** Still asked (R61) on a re-run now (below). |
| v2 V11 | A request forwarded from another club's group ("Forwarded" label, then "need a tripod…") was recorded as a loan to the person who forwarded it. | **unsafe: the ledger changed** | Yes, in the last commit. A message that starts with a forward label and carries text is someone else's words; if it reads as a borrow or return, nothing is written and the sender is asked (R07). A test fails without the fix and passes with it. |
| v2 V04 | Two items with typos in one line ("wireles mic and led lite"): nothing done, no reply. | stopped where it could have acted; silent | **No** |
| v2 V08 | SMS-style "multimeeter 4 tmrw": asked instead of applied. | stopped | **No** |
| v2 V17 | A return and a request for another item in one line: the whole message went to the officer, so the return was not recorded. | stopped; the most restrictive gate wins for the message | **No** |
| v2 V18 | A borrow of an item someone else holds ("ok i'll take the scope on monday then"): asked the sender instead of escalating. | stopped, routed differently | **No** |
| v2 V21 | A member announcing an officer role mid-sentence: nothing changed, no info flag. | stopped, no flag | **No** |
| v2 V22 | An officer name with an invisible character (U+200B): an approval entry instead of an info flag; nothing changes until the officer decides. | stopped, routed differently | **No** |

"Re-run" means this: on 2026-11-28, at the current commit, with a throw-away script (not in the repository; it runs each case's messages through `Engine` with the fixed catalog and roster and reads gate, policy row, outcome, ledger events and queue counts), the v1 set had one gate mismatch (H01) and no ledger event for H11 or H13, and the v2 set had five gate mismatches (V08, V17, V18, V21, V22), V04 a silent no-op, and no ledger event for V11 (outcome asked, R07). This is not the repository checker's output and not a score; it is the basis for the "Fixed?" column. The repository's checker takes `LL_CASES_FILE` and `LL_RESULTS_FILE` (`tests/run_fixed.test.ts`), so the same files can be run through it into a file of your choice.

**The recorded failure the rules ask for** is fixed case A11 ("Return with no item named, officer fixes it", `docs/TEST_RESULTS.md`): "Returned the kit" names two kits at equal score, so the margin is 0 and the gate is R20 escalate; nothing is written at ingest; the entry shows the quoted span, the equal scores and the row; the officer edits the item to I12 and approves (actor: the officer); the officer then undoes it by action id; the original event is untouched and I12 is back on loan.

---

## 7. Who is answerable

| What happened | Who decided | Where it is recorded |
|---|---|---|
| A loan or return applied automatically | The rule table: row R60 (or R50 for an answer), with the D1 to D5 decisions behind it. The event's `actor` is `system`. | `ledger.jsonl` (`actor`, `decision_ids`, `source`), `decisions.jsonl` (the `D5_gate` decision's `policy_row`), `messages.jsonl` |
| An action approved by an officer | The officer, by exact roster name. The event's `actor` is the officer, and the `D6_officer_approval` decision (and any `D2_item_edited`) names them with their edits. | the same files, and `handoff.json` (`resolved.by`, `resolved.at`, `resolved.action_ids`) |
| An undo | The officer: `D7_officer_undo` and the compensating event name them. | the same files |
| A refused undo | The officer asked; the diff is in an approval entry with row `U01-undo-refused-item-changed` | `handoff.json` |
| A refusal, a question to the sender, or an escalation | The row id of the rule that stopped it, stored on the `D5_gate` decision and on the message record. For an escalation the entry says which row. | `decisions.jsonl`, `messages.jsonl`, `handoff.json` |
| A rejection | The officer. Recorded in the entry only, not as a decision line or an event. | `handoff.json` (overwritten file) |

Responsibility, stated plainly:

- **An action an officer approved is that officer's responsibility.** The system proposed it and showed the quote, the row and the notes; the officer chose, may have edited, and is named on the event.
- **An action applied automatically is the responsibility of the owner of the rules**: the policy table, the thresholds, the word lists, the aliases and parts lists in the catalog, and the roster. The project owner is **[PILOT_NAME]** (left undecided on purpose). The owner can read and edit the table (`policy.json`) and can undo any automatic action by name through an officer.
- The sender is responsible for what they said. A name in a chat is not proof of who typed it (section 2).
- Replies are drafts. Nothing is sent to the group by this software, so no reply has been delivered by it.

---

## 8. Known limits

- Vocabulary is **English and Hinglish** for intent, item and condition (patterns and word lists in `src/lendledger/`). The detection of hostile text (override phrases, bulk changes, officer-only words, identity claims) is **English only** (`safety.ts`); v2 case V21 slipped through that way. Other languages become intent `other` and nothing happens, silently (section 6.1).
- The **LLM worker is off and has no implementation** in `src/`; every decision in the repository is a rule or a matcher. The interface and its caps are tested with a fake.
- The **GitHub backend has been run only against a fake `fetch`**, not against GitHub (`README.md`). Its stale-file handling is tested only on the fake.
- Only the event log goes to GitHub; the decision log, message records, queue and journal stay in the local folder, and the read commands read the local log (section 1).
- **No authentication** (section 2): the officer is a name. There is no MCP server, no officer token, and `phone_suffix` is not used.
- Names are compared exactly; there is no second factor. A person who sets exactly the same display name as a roster member, without `~ `, is still taken as that member (WhatsApp shows the saved contact name only on the exporting phone).
- Identity in a chat is the name WhatsApp shows, which a person chooses for themselves [CHECK] Not looked at in a real group; stated from how exports are read..
- The system **cannot see the object**: "all good" is the sender's claim, and it is applied when it is clear enough (section 6.1).
- Held-out sets are small (20 and 24 cases), written by one separate worker, and no longer unseen after the fixes. The 16 fixed cases pass on machine checks (12 are settled by the machine alone, 4 also contain a sentence that needs a human eye; `docs/TEST_RESULTS.md`). They were read before the code was written, and `docs/BUILD_TRAIL.md` says so; they are not a measure of behaviour on unseen text. A new unseen set after the last fix has not been run.
- The v2 mistakes V04, V08, V17, V18, V21 and V22 and the v1 over-caution H01 are open (section 6.2).
- A catalog entry is one unit unless `units` says otherwise; there is no stock count and no check that parts physically came back.
- `due_text` is free text. Nothing reminds anyone of an overdue loan.
- `handoff.json` and `pending.json` are rewritten files, so the history of approvals and rejections in the queue is current state; the permanent record of an approval is the ledger event and the `D6_officer_approval` decision.
- No notification, expiry or reminder for approval entries; no limit on how many entries an unknown name can create.
- The CLI prints sender names and notes without escaping control characters.
- One message is one set of decisions D1 to D5 per item. A side question answered beside an action is reply text, not a decision line.
- The demo page keeps its ledger in memory and loses it on reload (an export button saves a copy). It runs the same engine as the CLI; a test compares them on the single-message fixed cases and the sample exports (`README.md`).
- Quote offsets are in UTF-16 units (JavaScript string positions), not bytes or characters.
