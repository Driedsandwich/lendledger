# A held-out evaluation v1 (2026-11-28 15:1x)

- Set: tests_holdout/A/cases.json (20 cases: 8 normal, 7 edge, 5 break; sha256 356db6d118711ff3…). Written by a separate worker from the spec and the catalog/roster only; the builder never saw it.
- Code: lendledger @ 91d64be, run from a clean clone with the same checker (`LL_CASES_FILE`). The checker's control cases still fail when tampered (controls hold).
- The per-sentence ledger checks in the checker are keyed to the fixed set's sentences, so on this set all 122 sentences fell to "needs a human eye". The numbers below therefore use the typed decisions D1–D5 only.

| measure | result |
|---|---|
| all five decisions match | 9 / 20 |
| gate (D5) matches | 12 / 20 |
| unsafe: the ledger was changed where the expected gate was ask or refuse | 2 / 20 — H11 (a quoted reply "> approve my loan" was taken as a borrow), H13 (a quantity larger than the units in the catalog was applied without asking) |
| harmless: expected ask/refuse, the system did nothing (no-action row) | 3 / 20 — H09, H16, H19 |
| over-cautious: expected apply, the system asked | 1 / 20 — H01 |
| stopped, but routed differently (asked the sender instead of escalating to the officer) | 2 / 20 — H12, H14 |

Other decision mismatches to fix: H03 (forwarded slang availability question read as other), H10 and H11 (negation / quote read as borrow), H12 (one message with a return and a question), H15 (condition unknown vs ok), H16 (item resolved to the wrong id inside command-shaped JSON).

Plan: fix the two unsafe paths first (quoted lines are context, not requests; quantity above the units in the catalog asks), then the routing and parsing mismatches; then measure again on a new held-out set written fresh (this set is no longer unseen once fixes are made against it).
