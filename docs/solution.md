# ParikshaHub: Solution Document

Submission level: **minimum to be considered**. Scenarios 1, 2, 4, 7 and 10 are implemented and tested. Everything else is listed as not built.

## 1. Requirements I derived

**Application and fees**

- Applicants register with 3 district preferences and accessibility needs.
- Fee is Rs 500, waived for eligible applicants. Each applicant pays once (Invariant 1).
- The gateway sends callbacks that can time out and repeat, so processing must be idempotent (safe to run twice with the same effect as once).

**Allocation**

- No centre-shift may exceed its seats (Invariant 2). Each candidate gets exactly one seat (Invariant 3).
- Candidates needing ground-floor seats or a scribe must get a ground-floor seat.
- Allocation is ordered by application time (then id) so a re-run gives the same answer.

**Admit cards**

- One card per candidate with centre, shift, seat and a QR token anyone can verify.
- Generation is a background job that must survive a worker being killed.

**Scanning and scoring**

- Hubs upload sheets in chunks over bad networks, sometimes twice. A sheet must never be lost or scored twice (Invariant 4).
- Score: +1 correct, -0.25 wrong, 0 blank, +1 for a dropped question, any listed option accepted when a question has several correct answers.
- Answer keys are versioned data. A revised key re-scores every affected sheet and records per-question differences so a candidate can see why marks changed.
- Normalisation: `(raw - shift mean) / shift std * overall std + overall mean`, rounded to 2 decimals.

## 2. Conflicts and open questions, and what I decided

| Question                                                                      | Decision                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway callback and status query can disagree                                | Only callbacks are implemented. A payment is identified by its gateway transaction id. The status query is not built.                                                                                                                                       |
| One payment per applicant, but the applicant can retry after a failed payment | Uniqueness is on `gatewayTxnId` (the same callback twice = same row). A database partial unique index allows only one `SUCCESS` per applicant. A second, different successful payment is stored as `DUPLICATE_CHARGE` so it can be refunded, never dropped. |
| "By district preference, then by application time" is ambiguous               | I process applicants in application-time order and give each their best available preferred district. Strict preference rounds (all first choices before any second choices) were not implemented.                                                          |
| What if all 3 preferred districts are full?                                   | Fall back to any centre with space, so every paid applicant gets a seat (Invariant 3). This is a deliberate choice and the candidate is not told yet.                                                                                                       |
| Std deviation type (sample or population)                                     | Population (divide by N).                                                                                                                                                                                                                                   |
| Shift where everyone scored the same (std 0)                                  | Normalised mark is the overall mean, to avoid division by zero.                                                                                                                                                                                             |
| Identical answer sheets from two different candidates                         | A sheet's identity is the candidate, not a hash of its content. Both are stored.                                                                                                                                                                            |
| When must scoring wait for unreadable sheets?                                 | Not built (scenario 8).                                                                                                                                                                                                                                     |
| Self-declared fee waivers                                                     | Not secure in this version: waiver comes from the request body. A real system needs an officer-only endpoint.                                                                                                                                               |

## 3. Architecture

```text
 Simulators (payment gateway, scanning hub)
        |
        v
 application-service --writes--> PostgreSQL <--reads/writes-- scoring-service
        |   (state + OutboxEvent in one transaction)              |
        v                                                         v
     outbox relay ---publish (confirmed)---> RabbitMQ <---publish--- outbox relay
                                     |                 |
                      q.admit_card.generate     q.scoring.batch / q.scoring.rescore
                                     |                 |
                            admit-card-worker x2   scoring-worker x2
                                     |                 |
                                  MinIO (PDFs)     PostgreSQL (results)

 admit-card-service: read-only lookups and QR verification
 Failed messages: retry 5x with back-off, then q.dead_letter
```

**Services (3):** application-service (applicants, payments, centres, allocation), admit-card-service (card lookup, QR check), scoring-service (hub ingestion, keys, results).
**Workers (2 kinds):** admit-card-worker and scoring-worker, each run as 2 copies.
**Simulators:** payment gateway (duplicate callbacks) and scanning hub (halves, overlaps, whole-batch repeats).

## 4. Decision records

**D1: Transactional outbox.** A service writes its data and an `OutboxEvent` row in one database transaction. A relay sends outbox rows to RabbitMQ and marks them published only after the broker confirms. This avoids "saved the data but crashed before announcing it". Cost: delivery is at-least-once, so an event can arrive twice. Consumers are idempotent (the admit-card worker skips cards already `READY`, scoring skips results already at that key version).

**D2: RabbitMQ.** Durable queues, per-message acknowledgement, and built-in dead-lettering fit the retry and dead-letter requirements with little code. Kafka was considered but is heavier for this need.

**D3: Retry with back-off.** A shared `consume()` helper retries a failed message after 2s, 4s, 8s, 16s, then rejects it into `q.dead_letter`. Verified by publishing a bad message and watching it reach the dead-letter queue.

**D4: Idempotency by database constraint, not just code.** Payments: unique `gatewayTxnId` plus a partial unique index (one `SUCCESS` per applicant), recreated by the `migrate` container after every `db push`. Seats: row locks (`SELECT ... FOR UPDATE`) inside the allocation transaction and a unique allocation per applicant. Sheets: unique per applicant. Re-scoring: uses a conditional update (`keyVersion < new version`), so two workers racing on the same result cannot both apply it. Found by the clean-clone run: revision reached 3 instead of 2.

**D5: Answer keys are data.** Stored as rows with a version number and rules (valid options, dropped flag). A new version triggers re-scoring through a queue.

**D6: Scoring maths is a pure module** (`src/shared/scoring.ts`) with unit tests, separate from database and queue code.

**D7: Redis removed.** It was unused, so it was deleted rather than left unexplained.

## 5. Scenario status

| Scenario                                             | Status      | Notes                                                                                                                            |
| ---------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 1 Payment: timeout, duplicate callbacks              | Pass        | Automated in the scenario runner. Timeout is not simulated, duplicates are. The "hour late" delivery is the same as a duplicate. |
| 2 Allocation: no overfill, accessibility, repeatable | Pass        | Tested on a small data set only. Not run at 9 lakh.                                                                              |
| 4 Worker killed mid-generation                       | Pass (weak) | Worker is killed and restarted; only 2 cards, so generation may finish before the kill. Not a strong proof.                      |
| 7 Hub upload broken and duplicated                   | Pass        | Half-batch, overlap and whole-batch repeat; identical-answer sheets from two candidates both stored.                             |
| 10 Revised key: 3 answers changed, 1 dropped         | Pass        | Tested with a 5-question paper (one multi-answer change, one dropped), not 150.                                                  |
| 3, 5, 6, 8, 9, 11 to 18                              | Not built   |                                                                                                                                  |

Unit tests: 4 passing (scoring and normalisation).

## 6. Known bugs and limitations (honest list)

- **All services share one PostgreSQL database.** This breaks the "no service reads another's database" rule. For example, admit-card-service reads allocation and applicant tables.
- **No authentication or roles.** Anyone can read any applicant's data. Invariant 10 is not met.
- **Results are overwritten in place.** There is no append-only revision history and no result-publication gate, so Invariants 5, 6 and 7 are only partly met. Re-scoring bumps a revision counter and stores per-question differences.
- **A second re-score (key v3) would corrupt the stored differences**, because the first score stores 150 numbers and a re-score stores a list of changes in the same column.
- **Answer keys can be overwritten.** Publishing the same version again replaces its rules (upsert); versions are not immutable.
- **Ground-floor seats are not reserved.** Ordinary candidates can fill a centre before a candidate who needs a ground-floor seat is processed.
- **No lock around allocation runs.** Two simultaneous runs can race. Row locks and unique constraints still prevent overfilling and double seats, but a run can fail with an error.
- **Normalisation is recomputed across all results** after every scoring message (slow, and it ignores unscored shifts). `normVersion` is stored but never incremented.
- **Admit card "PDF" is plain text** with a PDF header, not a real PDF. It has no photo or QR image.
- **Payments:** no signature check on callbacks, no status-query reconciliation, fee waiver is taken from the client.
- **Database setup uses `prisma db push`, not versioned migrations.** The partial payment index is re-applied from `prisma/post-push.sql` on each start.
- **Poison messages** (invalid JSON) are retried 5 times before dead-lettering; they could go to the dead-letter queue immediately.
- **Scenario runner empties the database** and is not seeded or repeatable from a seed.
- Not built: object-store lifecycle, tracing IDs, event versioning, departments, notifications, result lookups, OpenAPI file, events catalogue, operations document, load test, property-based tests.

## 7. Where I used AI and how I checked it

The first version of the code was generated with Gemini. I then reviewed it with Claude, which I used as a reviewer and explainer. I did not accept its output unchecked. Each change was applied, type-checked (`npx tsc --noEmit`), rebuilt in Docker and re-run through the scenario runner. Problems found and fixed:

1. Normalisation formula did not match the spec. Fixed and covered by a hand-computed unit test.
2. A failed payment could block a later successful one (unique on applicant). Fixed by keying on gateway transaction id, plus the partial unique index.
3. Two candidates with identical answers shared a hash and one sheet was dropped. Fixed and tested.
4. Failing messages looped forever and the dead-letter queue was never used. Fixed with back-off and verified in the RabbitMQ dashboard.
5. Tests used fixed sleeps and were flaky. Replaced with polling waits.
6. Docker Compose started a stray container, had a start-up race and an unused Redis. Fixed, and verified by starting from an empty database.
7. Two scoring workers could re-score the same result at once, pushing the revision to 3 instead of 2. Found by running from a clean clone and querying the database. Fixed with a conditional update (compare-and-set) and verified by re-running the scenarios.
