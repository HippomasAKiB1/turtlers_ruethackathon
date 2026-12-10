# Night Watch — real-time fraud rule engine

BYTE CITY AI Hackathon, RUET CSE Fest 2K27, Mission 01.

## Team

**Team Turtlers**, American International University-Bangladesh (AIUB)

- Akib Hasan Pyil
- KM Mubin
- Abdullah Omar Faruk
- Arnob Das

One HTTP service, two endpoints:

| Method | Path | What it does |
|---|---|---|
| GET | `/health` | `{"status":"ok"}`, HTTP 200 |
| POST | `/decide` | One event in, one decision out (APPROVE / HOLD / DECLINE / ACK, or a 4xx error) |

## Setup and run

```bash
node server.js            # Node 18+, no dependencies; listens on $PORT (default 3000)
node test/replay.js <Night_Watch_Night_0.json> http://localhost:3000   # replays a practice night and diffs every response
```

Deployed as a single always-on Node process (Render web service, start command `node server.js`). All state is in memory, per `session_id`.

## Tech stack

- Node.js (built-in `http` module only). No framework, no database, no npm dependencies.
- Rationale: one process keeps every night's state in memory. Node runs JavaScript on a single thread, so two requests for the same account can't interleave. That handles the "rush hour" concurrency without any locks.

## Architecture in plain English

| File | Responsibility |
|---|---|
| `server.js` | HTTP layer and request validation (`MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT`). Invalid events never touch state. |
| `engine.js` | Per-night state: balances, holds, freezes, hold capacity per Dhaka hour, confirmed-fraud payees, history. Puts events back in `seq` order, runs the decision pipeline and the rule engine. |
| `features.js` | The keyword table's features (`f.*`), each defined by event types, shared key, window, aggregation and whether the current event counts. One generic function computes them all from the night's history. |
| `compile.js` | Turns each rule's spoken English into an exact rule (`when` / `then` / `stop`). |

### How an event flows

1. **Validate.** A bad event gets 400 with its error code. It doesn't take its seq's turn and changes nothing.
2. **Order.** Each night has a `next` seq it expects. A valid event goes into a pending buffer, and the request waits there.
   - When `next` is in the buffer, it's processed and its response is stored, then `next` moves on. This repeats.
   - If there's a hole, a gap timer (`config.gap_timeout_ms`, 1500 ms) starts. When it fires, that seq is given up and processing continues.
   - A late copy of a given-up seq gets `409 STALE_SEQ`.
3. **Idempotency.** A duplicate (same seq, same payload apart from `received_at`) gets the stored response byte for byte, even if the rules have changed since. If the event is still waiting in the buffer, the duplicate waits for the same result. The same seq with a different payload gets `409 PAYLOAD_MISMATCH`.
4. **Decision pipeline** (Problem Statement §10.2):
   - money in: credit, APPROVE
   - frozen account: DECLINE `ACCOUNT_FROZEN`
   - available balance below the amount: DECLINE `INSUFFICIENT_FUNDS`
   - rule engine
   - hold capacity: a HOLD past this hour's capacity becomes APPROVE `HOLD_CAPACITY_EXCEEDED`
   - freeze: a DECLINE where a matched DECLINE rule says freeze freezes the account
   - apply the money effect and store the response
5. **Analyst verdicts.** FRAUD on an open hold releases the reserved amount. LEGIT captures it, and on an INTERNAL transfer credits the receiver. A FRAUD verdict on any transfer marks its payee `confirmed_fraud` for the rest of the night.

### Rule engine

- Enabled rules are evaluated in `priority` order, ties broken by `id`. A matching rule with `stop` ends evaluation.
- **Strictest decision wins: DECLINE > HOLD > APPROVE.**
- `matched_rules` lists every matched rule in evaluation order.
- `reason_codes` only contains reasons from matched rules whose decision equals the final decision. Weaker matches don't leak their reasons.
- No match: the ruleset's default.
- Operators follow the spec exactly:
  - A missing or null fact makes every leaf false, except `is_missing`.
  - Types are strict: booleans are not numbers.
  - `contains_any` is NFC-normalised and case-insensitive.
- `facts` in the response holds every built-in fact and feature an enabled rule reads, with `null` for a missing value. `event.*` fields are not echoed.

### Rule compiler (explainability)

The desk always speaks with fixed conventions (Rule Language §1.7), so `compile.js` is a deterministic pattern parser, not an LLM. The same text always gives the same rule, and every compile takes well under a millisecond.

1. **Outcome.** The fixed outcome words give the decision (`decline / hold / approve it`), the reason (`as an account takeover`, ...), `freeze the account`, and stop (`don't check any further rules`) or continue (`keep checking the rest`).
2. **Strip and protect.** The outcome phrases are removed. Quoted strings and the parenthesised "four kinds of outgoing payment" are swapped for placeholders, so their commas and "or"s can't split clauses.
3. **Structure.**
   - `either ... or ...` and `any one of these` become `any`.
   - `both ... and ...`, `all of these`, and the comma/"and" list at top level become `all`.
   - `it is not the case that` becomes `not`.
4. **Leaves.** Each clause is matched to one keyword-table entry by its meaning (for example "failed to log in ... in the 45 minutes before" is `f.failed_logins_45m`). The comparator comes from the desk's fixed words:
   - `X or more` / `at least X` → `gte`
   - `more than X` → `gt`
   - `is one of` → `in`
   - `is none of` → `not_in`
   - `contains any of these, ignoring case` → `contains_any`
   - `is missing or null` → `is_missing`
5. **Fallback.** A clause the parser can't link to any keyword becomes a missing fact, so its leaf is false. That matches how the spec treats anything outside the keyword table. The ruleset is still accepted with an ACK; we never answer 422 on purpose.

## Testing

All three scripts take a base URL, so they run against local or production:

- `test/replay.js <night.json> <url>` replays a practice night. It sends out-of-order waves concurrently in the given order and diffs status, decision, reason_codes, matched_rules, actions, balance_after and facts. Night 0 (P-03): **7/7 deliveries match in production**.
- `test/edge.js <url>` covers 19 edge cases:
  - every validation error
  - duplicates, `PAYLOAD_MISMATCH`, gap timeout, `STALE_SEQ`
  - hold capacity, freeze, a credit into a frozen account
  - an analyst FRAUD verdict
  - strictest-wins with reason filtering
- `test/rush.js <url>` sends 30 withdrawals for one account at once, in shuffled order. Exactly the first 10 by seq are approved and the balance ends at 0. p95 latency against production is about 0.2 s (limit 8 s).

## AI coding assistants used

- **Claude Code** (Anthropic, model Claude Opus 5.5): spec reading, architecture, code generation, review.

No AI model runs inside the service. Rules are compiled by deterministic code.

## Credits

Node.js standard library only. Problem statement and rule language by the RUET CSE Fest 2K27 organisers.
