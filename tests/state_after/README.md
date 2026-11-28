Cases that carry `expected.state_after` (see the comment above `interface StateAfter` in tests/run_fixed.test.ts).
`cases.json` must pass; `cases_wrong.json` is the same six cases with one deliberately wrong end state each and must FAIL on every one.
tests/state_after.test.ts runs both through the checker with `LL_CASES_FILE`. The 16 fixed cases in tests/fixed/ are not touched.
