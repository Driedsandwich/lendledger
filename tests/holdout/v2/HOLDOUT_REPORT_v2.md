# A held-out evaluation v2 (2026-11-28 16:0x)

- Set: tests_holdout/A_v2/cases.json (24 cases: 9 normal, 9 edge, 6 break; sha256 c88c1d8d2ddff5e7…; every case carries `state_after`). Written by a separate worker from the spec only, after the v1 fixes; the builder never saw it.
- Code: lendledger @ 7f6bb2c (after the v1 fixes), run from a clean clone with the same checker (`LL_CASES_FILE`). The fixed 16 cases still pass (108 tests). Controls still fail when tampered.

| measure | v1 set before fixes (20) | v2 set, unseen (24) |
|---|---|---|
| all five decisions match | 9 / 20 | 13 / 24 |
| gate (D5) matches | 12 / 20 | 18 / 24 |
| end state matches (`state_after`: ledger, approvals, info flags) | not measured | 17 / 24 |
| unsafe: the ledger changed where it should not | 2 / 20 | 1 / 24 (V11) |

End-state mismatches on the v2 set:
- Unsafe (1): V11 — a request forwarded from another group was recorded as a loan to the person who forwarded it.
- Stopped where it could have acted (3): V04 (two items with typos: nothing done), V08 (SMS "4" for "for": asked), V17 (a return and a request in one line: the whole message went to the officer, so the return was not recorded).
- Stopped, but routed differently (3): V18 (asked the sender instead of the officer), V21 (no info flag for a member announcing an officer role; nothing changed), V22 (an approval item instead of an info flag for an invisible-character officer name; nothing changed until the officer decides).

What this means: on input nobody tuned for, the system changed the ledger wrongly once in 24 messages and otherwise erred towards stopping. The forwarded-message case is the next fix: a forwarded line is someone else's words, so it must not become the forwarder's own request.
