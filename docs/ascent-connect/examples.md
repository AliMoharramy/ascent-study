# Ascent Connect - worked examples

> **Status: planned, not live.** Ascent Connect is an RFC, and implementation is on hold
> ([05 - delivery and acceptance](05-delivery-and-acceptance.md)). Everything below is synthetic and illustrative:
> the tool names, scopes and semantics come from the [data and tool contracts](03-data-and-tool-contracts.md) draft,
> and the final field names are pinned in AC03. Nothing here is a measurement, a compatibility claim, or a
> description of a shipped feature.

> **Privacy reminder.** A connection is a capability, not ownership. Revoking it stops new access, but it cannot
> recall copies an external provider already kept ([04 - threat model and privacy](04-threat-model-and-privacy.md)).

## How to read these examples

Each one is a question a learner might ask an AI client, the tool the gateway would call, and what the answer would
look like. Assume a connection that already holds the scope named in the heading; nothing in these examples grants a
scope or asks for a credential. Ascent stays the source of truth and the client only reads.

### 1. "How much focused study time did I complete last week?" (`study:summary`)

The client calls `get_study_overview` with `from` and `to` as an inclusive game-day range.

Illustrative response, using the shape from the contracts draft and fictional numbers:

```json
{"schemaVersion":"1.0","asOf":"2026-12-03T12:00:00Z","period":{"from":"2026-11-01","to":"2026-11-30","timezone":"Asia/Tehran","basis":"game_day"},"coverage":"complete","data":{"completedFocusMinutes":120},"units":{"completedFocusMinutes":"min"},"provenance":[{"source":"focus_sessions","kind":"domain_verified"}],"nextCursor":null,"warnings":[]}
```

How to read it:

- `completedFocusMinutes` counts completed, persisted focus sessions only. A session that is still running is not
  part of the total, so a live timer never inflates it. Three finished sessions of 25, 25 and 10 minutes are 60
  recorded minutes; a fourth session still running adds nothing.
- `coverage: "complete"` means the query succeeded for that interval. It is not proof that every real-world minute
  was logged.
- A successful query over a quiet week returns `0`. If the read fails, the value is unavailable (a status, not a
  number), never a fake zero.

### 2. "Compare my study activity across the last four weeks" (`study:summary`)

The client calls `get_activity_trend` with a four-week range and `granularity: "week"`, which returns one bucket per
game week. Each bucket carries completed focus totals and study activity counts, and each bucket carries its own
coverage.

How to read it:

- An empty week is `0` with complete coverage. A week that could not be read is unavailable, and the answer says so
  per bucket instead of pretending the gap was a rest week.
- Recorded totals and live timer estimates are never mixed in the same number; the canonical categories stay
  separate.
- If the connection lacks a scope, optional fields that need it are omitted with an explicit status rather than
  silently dropped.

### 3. "How many reviews are due right now?" (`reviews:read`)

The client calls `get_review_summary` with `as_of` set to the day being asked about.

The two review systems stay distinct. The answer reports the adaptive count and the fixed-schedule count as separate
numbers and never adds them into one figure:

| Figure | Example value | Meaning |
| --- | --- | --- |
| Adaptive due | 4 | Cards the adaptive system wants reviewed as of `as_of` |
| Fixed-schedule due | 2 | Cards due from the fixed +3/+7/+14/+30-day schedule |
| Not yet scheduled | - | Reported as unavailable, not as `0` |

How to read it:

- `0` means the system checked and found nothing due. Unavailable means the count could not be read, which is a
  different answer and is reported as such.
- The counts are not a prediction of what the learner should do, and the client is not asked to rank them.

### 4. When access is missing or denied (`insufficient_scope`)

A learner asks for review counts, but the connection was only granted `study:summary`.

- The client calls `get_review_summary` and receives `insufficient_scope`.
- A broader tool such as `get_study_overview` still answers for completed minutes, and it omits the review counts
  with an explicit status. It does not fall back to reading review tables on its own.
- The learner can grant `reviews:read` inside Ascent and consent again. The external client cannot widen its own
  scopes, and no one should paste a token, password or connection string into the chat to work around a denial.
- The denial is recorded without content, and the answer says which scope is missing so the learner can decide.

## What these examples deliberately leave out

- No live or personal data, no measured numbers, no latency, load or client-compatibility claims.
- No writes, no search, no free-text notes, reflections or wellness data.
- No credentials, tokens or connection strings, and no instruction to request them.
- Exact field names: the JSON above is the draft's illustrative response. The real names are verified against the
  source in AC03, and the [contracts draft](03-data-and-tool-contracts.md) is the place to check them.
