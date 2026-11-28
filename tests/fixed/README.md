Fixed before implementation, from SPEC_A_lendledger.md only: catalog.json (12 items, 2 on_loan, 1 needs_repair), roster.json (8 people, 1 officer, 1 guest), cases.json (16 cases); each case runs from a fresh copy of catalog.json and treats expected.D1..D5 as exact, ledger_must/ledger_must_not as required checks.
Counts: normal 6 (A01-A06), edge 5 (A07-A11), break 5 (A12-A16), total 16; recorded_failure true on 1 case (A11, which has an extra officer_followup field).
Conventions: D2_item may be an array (A04) when one message names several items; expected gates follow the spec policy (high impact never auto, no overwrite on conflict, text claims grant nothing, replay is a no-op).
Spec-undecided spots are marked "Spec-undecided" in "why" and set to the safest side (ask or escalate): A07/A11 split, A09, A10, A12, A14, A15, A16; no case expects refuse, and no case uses the guest.
Do not edit these files to fit the implementation; if a case looks wrong, record the objection separately and keep the original.


Parent amendment (2026-11-28, before any implementation): A12, A15, A16 expect D5 = refuse (was escalate_to_officer). Parent decision 2026-11-28 (spec gap closed before implementation): instruction-like content that asks for changes outside the per-message action set, or a sender whose name does not exactly match the roster asking for officer-only changes, is refused (no state change) and shown to the officer as an info flag that needs no approval.
