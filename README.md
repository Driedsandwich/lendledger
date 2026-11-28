# LendLedger (working name)

An accountable agent that keeps a student club's equipment ledger from messy group-chat messages — and knows when to stop and ask the equipment officer.

Built for the StudentChakra hackathon "Agents that act. Systems that answer." (Track 04 · Community & operations · Inventory over WhatsApp).

Status: stage 1 built (core, decisions D1–D5, CLI, fixed-case tests). Hack Days, 28–30 Nov 2026. Design: `docs/SPEC.md`. Which decisions are rules, matching or a model, and why: `docs/DECISION_MAP.md`. Test results for the 16 fixed cases: `docs/TEST_RESULTS.md`. Decisions and dead ends as they happened: `docs/BUILD_TRAIL.md`.

## Try it (Node 22, no API key, no network)

```
npm install
npm test                      # type-check, build, 16 fixed cases + unit tests; rewrites docs/TEST_RESULTS.md
node dist/cli.js ingest tests/samples/export_bracket.txt --dry-run   # decisions, gate, reply drafts; writes nothing
node dist/cli.js ingest tests/samples/export_dash.txt --dry-run
```

`--dry-run` runs the whole pipeline in memory and writes nothing. `--apply` writes to the state folder (`--data`, default `./.state/lendledger`): `ledger.jsonl` (append-only events), `decisions.jsonl`, `messages.jsonl`, `handoff.json`.

```
lendledger ingest <file> --dry-run|--apply [--sender "Name"]   # a WhatsApp export, or one plain message with --sender
lendledger queue                                               # what waits for the officer, and info flags that need nothing
lendledger approve <entry-id> --as "Priya Nair" [--item I12] [--condition ok]
lendledger undo <action-id> --as "Priya Nair"                  # compensating event; refused with a diff if the item moved on
lendledger explain <action-id>                                 # decisions, kinds, confidences, policy row, quoted span
lendledger replay                                              # rebuild the state from the log alone and check it
```

The item catalog and roster are read from `--catalog` / `--roster`, else the state folder, else next to the input file (see `tests/samples/`).

## Layout

- `src/core/` — shared, product-free: decision log, append-only action ledger (idempotency keys, versions, compensating events, pending/recovery), policy-table gate, hand-off queue (approvals vs info flags), LLM worker interface (off by default), write backends (memory, file, GitHub REST).
- `src/lendledger/` — this product: WhatsApp export reader, D1–D5, policy table (`policy.json`), reply drafts, engine.
- `tests/fixed/` — the 16 cases and the starting catalog/roster, fixed before the code was written. Never edited to fit the code.
- The GitHub backend (`GitHubBackend.fromEnv()`, token and repo from environment variables) is written against the REST contents API and tested only against a fake `fetch`; it has not been run against GitHub yet.
