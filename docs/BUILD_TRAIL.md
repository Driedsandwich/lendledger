# Build trail

Decisions, dead ends and reversals, written when they happen (newest last).

## 2026-11-28
- Chose the problem "Inventory over WhatsApp" for a student club / lab equipment officer. Why: items come back damaged and get lent again; the ledger lives in someone's memory. The rules reward systems that stop when they are unsure, and a lending ledger has objective right/wrong answers.
- Decided the system must work with rules and structured matching alone; an LLM worker is optional and off by default. Why: judges must be able to run it on their own input without keys, and the rules ask to use LLMs "only where it earns its place".
- Decided the real write target is a ledger file in a GitHub repository (one commit per applied action, compensating commits for undo). Why: it gives a real, inspectable side effect without new accounts.
- Fixed the test inputs before writing code, produced separately from the implementation, so the tests cannot be fitted to the code.
