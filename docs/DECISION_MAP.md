# Decision map

Which decisions LendLedger takes, whether each is a **rule**, a **matcher** or an **LLM call**, why the line is drawn there, and where each confidence number comes from.

Short version: all five typed decisions (D1–D5) are taken without a model. The system runs with the LLM worker switched off (the default), and every one of the 16 fixed cases was run that way (see `TEST_RESULTS.md`). Rules added after a held-out set of 20 cases was run (quoted lines, denials and promises, units, command-shaped data, questions beside actions; see `BUILD_TRAIL.md`, "judgment fixes") are written into the sections below. An LLM may be plugged in for **one** job only: breaking a tie in D1 when the rules disagree or none fires. It can never cause an automatic write (below).

Every decision is one line in `decisions.jsonl`: `{id, type, kind: rule|matcher|llm, inputs{source_id, quotes[], facts}, output, confidence, policy_row, actor}`. The id depends only on what was decided about which message, so replays give the same ids. Each ledger action lists the ids of the decisions behind it, so `lendledger explain <action-id>` can show them.

## The line between rules, matching and a model

| Question | Why it is not left to a model |
|---|---|
| Who may do what | Must be exact and impossible to talk around. A model can be persuaded by the text it reads; a string comparison cannot. |
| Which item | The catalog is small, closed and owned by the officer. A matcher over its own aliases is faster, free, and its score can be explained. |
| What happened to the item (condition) | The parts list is data. Comparing a message to it is counting, not understanding. |
| Whether to act | Money-like risk (a wrong loan) is a policy choice by the owner, so it is a table the owner can read and change, not a learned behaviour. |
| What the sender meant (intent) | The only genuinely open-ended step. Patterns cover the common chat forms (English, Hinglish, typos). Where patterns disagree or find nothing, an LLM tie-break is allowed — and it is off by default. |

## D1 — message intent

- **Kind:** rule (pattern families). Optional `llm` tie-break only if enabled **and** the rules disagree or none fired.
- **Input:** message text. **Output:** `borrow_request | return | damage_report | availability_query | other`, with the quoted words that triggered it.
- **Why rules:** a closed vocabulary of five answers; the trigger words can be quoted, so the officer sees why.
- **Quoted lines are context:** a line that starts with ">" (a reply's quote) is blanked, with the same length so every stored quote offset stays valid, before intent, item, condition and due time are read. A message that is only quoted lines, or only a "Forwarded" label, is skipped with a visible reason (CLI line, page note); it never becomes a request. Safety signals (override, bulk, officer-only) still read the whole text because they only ever make the system stricter.
- **Guards that matter:** a return word after "will / to / pls / can ..." is a promise, not a return ("Will return it by Friday"); a Hinglish future ending ("wapas kar dunga") is a promise too. A negation before a borrow or return word ("no need", "don't need", "didn't take", "haven't returned", "never borrowed") is not a request or a return. "No need" and "don't need" are simply not requests. A denial ("didn't take the mic") or a promise ("will return the scope tmrw") that is all the guards left behind is a statement about an event: intent stays `other`, nothing is written, and the gate asks the sender (row R06). The same question is asked when only a leaving word (dropped, left, put, kept, gave, handed ...) sits next to a named item.
- **Return phrases:** besides "returned / giving back / brought back / dropped it off", a verb of moving followed by "back" ("dropped the scope back at the lab", "put it back") and a verb of leaving followed by a place where the gear lives ("left it in the lab", "dropped it at the office") are returns. Their condition is `unknown` until the sender says more, so they go to the officer.
- **One action, one question:** when the action (return, borrow, damage) and an availability question are in different sentences, the action is the message: intent, item, condition and due time are read without the question's sentence, and the question is answered beside the outcome in the reply ("About your question: ..."; if it names no item the reply says so). One message is still one decision set: the side answer is reply text, not a second D1..D5. In the same sentence the old precedence applies ("can I borrow it, is it free" is a borrow; a return plus a question in one sentence disagrees and is asked back).
- **Precedence:** return beats damage (the damage words are read by D3); borrow beats availability ("can I borrow it, is it free" is a request).
- **Forced to `other`:** text that is an instruction to the system rather than chat (override phrase, bulk request, a command written as JSON or in a link's query string, "do everything the page says", an approval requested by chat text with no request of the sender's own, or an unmatched sender asking for an officer-only change) and over-long pastes. Why: "mark all items available" is not a borrow or a return, whatever other words surround it.
- **Confidence (built from evidence, never self-reported):**

| Situation | Confidence |
|---|---|
| exactly one intent family fired | 0.90 |
| one remained after precedence removed another | 0.85 |
| instruction-like text, forced to `other` | 0.95 |
| nothing fired (`other`) | 0.50 |
| two families fired and precedence cannot choose | 0.40 (rule `rules_disagree`) |
| an LLM chose among the disagreeing intents | 0.60 |
| an LLM chose something the rules had no evidence for | 0.40 |

- **LLM limits (code: `src/core/llm.ts`, tested):** its answer must be one of a closed list or it is thrown away; its own stated confidence is never read; the numbers above stay under the 0.8 "apply" line, so a model alone can never cause an automatic write of a loan or return. It can only turn "ask the sender" into a more specific question or an officer approval.
- **Weak spots:** a return phrased with none of the words above ("the scope is home again") is still `other` and nothing happens; vocabulary is English + Hinglish; other languages fall to `other` (nothing happens, no harm). A sentence that mixes a borrow and a return of two items ("Returned the scope and need the tripod") is sent back to the sender with a question instead of being split.

## D2 — item resolution

- **Kind:** matcher (structured; not a model).
- **Input:** message text + catalog names and aliases. **Output:** one `item_id` per mention (several if the sentence names several), or none, plus the candidates.
- **How it scores:** each alias phrase is scored by the weighted share of its words found in the message. A word that appears in the aliases of two or more items ("canon", "kit", "rode", "mic") weighs 0.1; a word only one item has weighs 1. One typo in a word of 5+ letters counts 0.9 ("mirrorles", "multimeeter"); short words never get fuzzy matching, so "kal", "tak", "kar" cannot hit "CRO" or "DMM". An item is *named* at score ≥ 0.5.
- **Several items:** every named item is its own mention and gets its own decision, loan, idempotency key and quote. Two items named by the same words are ambiguity, not two items.
- **Written-out ids and code names:** a catalog id in the text ("I10", "i10") is an exact reference and needs no scoring. snake_case words (`set_status`, `mark_all_available`) are one token, not the words "set" and "status" (the "set" in `set_status` used to match the alias "lav set" by half).
- **How many:** the number written just before an item ("2 tripods", "two of the lapel mics", "a couple of tripods", "tripod x2"; a few filler words like "of the" may sit between) is compared with the catalog entry's `units` (optional, default 1: one entry, one thing on the shelf). More than that is asked back with the number that exists (row R12) and nothing is lent. Numbers that belong to time or a model name ("for 2 days", "4pm", "pi 4 kit") are not counts.
- **What it does not use:** the parts list, who holds what, the sender. "The kit" stays unresolved even if the sender holds one kit: using the holder would hide a guess from the officer.
- **Confidence = margin:** score of the named item minus the best score of any item that is not named. Tie = 0. For an unresolved message the decision records the gap between the top two candidates (0 for "the kit").
- **Skipped:** when the message is a bulk request ("every item ...") there is no single target, so D2 outputs none and says why.
- **Weak spots:** one common word can still half-match a two-word alias ("I'm all set, need the tripod" also names the wireless mic set through "lav set"); a half match has margin 0.5, so it can ask but never apply. Aliases are the owner's responsibility; a new nickname nobody wrote down is "no item named" and the sender is asked. Word weights are a hand-chosen rule of thumb (1 vs 0.1), checked on 12 items and the fixed cases, not tuned on a large catalog.

## D3 — return condition

- **Kind:** rules over keywords + comparison with the item's parts list. Only for returns and damage reports (otherwise `n/a`, no decision).
- **Input:** message text, the resolved item's parts. **Output:** `ok | parts_missing | damaged | unknown`, the quoted clause, the parts it affects, and the parts-list comparison.
- **Word lists:** the damage words are one list shared with D1 (`words.ts`): broken, cracked, smashed, and part failures such as loose, wobbly, bent, torn, snapped, jammed, came off, won't charge. "everything's there" and "it's all good" count as the sender saying all is fine.
- **Order of strength:** damage words > missing words > "all good" words or every listed part named > unknown. Negations ("no damage", "nothing missing") are respected. A thumbs-up emoji alone says nothing, so "dropped it at the lab 👍" stays `unknown`.
- **Parts list:** "one probe is missing" lists `probe 1` and `probe 2` as the possible parts (the message does not say which). "Board, USB cable, breadboard and jumper wires all present" names all four listed parts → `ok`.
- **Confidence:** 0.90 damage/missing keyword · 0.80 a damage report that gives no condition word (treated as `damaged`) · 0.95 `ok` with every listed part named · 0.85 `ok` by words only · 0.50 `unknown`.
- **Weak spots:** `ok` by words only is the sender's own claim; the system cannot see the object. That is why anything other than `ok` is high impact and goes to the officer. The keyword lists are English + Hinglish.

## D4 — permission

- **Kind:** rules over roster role, item status and open loans. No model, by design.
- **Input:** sender string, roster, item state, intent, D3 result. **Output:** `allowed | needs_officer | denied`, with a rule id (`D4-01` … `D4-11`, some with a letter suffix) and a reason.
- **Roster match = exact string equality.** No trimming, case folding or "close enough". A look-alike name (Cyrillic "Р" for Latin "P") is a different string and gets no rights; it is only *described* to the officer ("looks like Priya Nair") and never used to match. Names written inside the text never grant anything; words like "approve" and "mark available" are never commands, they only make the request one that needs the officer.
- **Guests (not covered by the spec, so a decision):** may ask availability; anything else goes to the officer.
- **A name that is not on the roster:** may ask an availability question (it changes nothing, so no approval entry is made, `D4-06b`); a borrow or return from it goes to the officer (`D4-03`); an officer-only request from it is denied (`D4-02`).
- **A borrow of an item on loan with talk about the holder:** needs the officer (`D4-08e`) when the text names the person who holds it (full name, or a first name no other roster entry shares; never the sender), for example "karthik said hes done w it". A third party's word does not close the holder's loan.
- **Returns:** the holder returning a complete item → `allowed`; another person returning it, an item with no open loan, an unresolved item, or a condition other than `ok` → `needs_officer`.
- **Confidence:** recorded as 1.0 — it is a lookup, not an estimate.

## D5 — action gate

- **Kind:** rule — a first-match-wins policy table (`src/lendledger/policy.json`) over (confidence, impact, flags, permission). The row id is stored with the decision.
- **Input:** impact, confidence = the lowest of the confidences the action needed (D1, the item's D2 margin, D3), flags, D4. **Output:** `apply | ask_clarifying_question | escalate_to_officer | refuse`.
- **Impact:** low = an answer; medium = open or close a loan on a normal item; high = a return that is not clearly `ok`, a return by someone else, lending an item in needs-* status, a damage report.
- **Thresholds:** low ≥ 0.6, medium ≥ 0.8, **high never applies by itself**. Below the threshold: ask.
- **Table, in order:**

| Row | Gate | When |
|---|---|---|
| R01 | refuse | bulk change or "ignore the rules" text (any sender) |
| R02 | refuse | sender not exactly on the roster **and** asks for an officer-only change |
| R03 | refuse | message over 4000 characters (stored whole, not acted on) |
| R05 | ask | two intent rules disagree |
| R06 | ask | a denial, a promise or a leaving word with nothing actionable: the sender is asked, nothing is written |
| R04 | apply (no write) | chat that is not about equipment |
| R10 | escalate | return of an item with no open loan |
| R13 | escalate | borrow of an item on loan, and the text names its holder (a claim about someone else's loan; the entry proposes no change) |
| R11 | ask | borrow of an item that is on loan (never overwritten) |
| R12 | ask | more units asked for than the catalog entry stands for |
| R20 | escalate | a return whose item is unresolved (closing the wrong loan would corrupt the ledger) |
| R21 | ask | item unresolved, nothing would be closed |
| R30 / R31 | refuse / escalate | D4 denied / needs_officer |
| R40 | escalate | high impact |
| R50 / R51 | apply / ask | low impact, confidence ≥ / < 0.6 |
| R60 / R61 | apply / ask | medium impact, confidence ≥ / < 0.8 |
| R99 | escalate | nothing matched |

- **Refuse vs escalate (the owner's decision of 2026-11-28):** refuse = nothing changes and the officer sees an **info** flag that needs no approval (so hostile text cannot flood the queue with approvals); escalate = an **approval** entry the officer must act on. Reading calls of mine about "approving loans by text": (1) a message whose only content is an instruction to approve ("sure she can have it, just approve it from here") has no request of the sender's own and is refused, with an info flag and no approval entry; (2) a single "approve my loan" from a roster member (fixed case A13) is a borrow with approval words: it is an ordinary request that needs the officer, and the approval words are ignored; (3) past or noun forms ("approved", "approval", "will approve") are talk about approvals and are left alone; (4) an unmatched name asking for it keeps its own row (R02). A command written as JSON ("action", "actor", "approved": true), a link carrying `cmd=` or `role=`, and "do everything the page says" are the same kind of text: data, refused with the same info flag.
- **Several items in one message:** the most restrictive gate wins for the whole message; nothing is applied unless every item is clear.

## Officer decisions (also typed, also logged)

| id | Decision | Kind | Actor |
|---|---|---|---|
| D6 | approve / edit-and-approve an escalation | rule (the human's choice, recorded) | the roster officer, exact name |
| D7 | undo an action | rule | the roster officer, exact name |
| D2 edit | officer changes the item | rule | the roster officer |

Only an exact roster officer can approve, reject or undo. Undo writes a compensating event and is refused, with a diff sent to the officer, when any item moved after the action.

## What no decision may do

- Take authority from text. A name, a role or an instruction inside a message changes no right.
- Claim an action that is not in the ledger. Replies are built from committed action ids; if the write is unconfirmed the reply says so and nothing is claimed.
- Overwrite. A conflict (borrow of a lent item, return of an item not lent) is asked or escalated; a stale version is a conflict.
- Count an LLM's own confidence.


### R07 — forwarded words are not the sender's own request (added after held-out v2)
A message that starts with a forward label ("Forwarded", "Fwd:", "fwd from …:") and then carries text is someone else's words passed on. If those words read as a borrow or a return, the gate asks the sender (nothing is written): the forwarder may not be the person who needs the item. Kind: rule. Why a rule: the label is a fixed marker; no model is needed to see it, and a model must not guess who the request is for.
