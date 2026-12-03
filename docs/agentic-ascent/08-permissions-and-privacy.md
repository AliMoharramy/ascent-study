# A0.2 — Permissions, autonomy and privacy

**Status:** OD01–OD08 product scope is ratified; no runtime grant is created by that ratification, RFC approval or this document.
**Evidence baseline:** `1bff3aa508dc3b0caad5e16c8966b8d5df23aad1`
**Related:** [Harness](06-agent-harness-contracts.md), [persistence](07-persistence-and-migrations.md), [catalog](tool-catalog.v1.json).

## 1. Two independent permissions

Agentic Ascent separates permission to send selected data to an AI provider from permission for the server to execute a domain action. They are separate records, settings, explanations and revocation paths.

1. **Data-sharing consent** names categories of account data, purpose, provider/processing destination where feasible, retention behavior and scope. A distinct `agent_conversation` grant is required before the current user-authored turn is sent for remote processing. That grant does not authorize retrieving account data for the model or appending it to context; every retrieved account-data category needs its own active sharing grant for the purpose and provider. Consent is checked before retrieval/context assembly and again immediately before the single planner request. A local app read or an execution grant does not grant provider sharing.
2. **Execution grant** names permitted action classes, risk ceiling, quotas, expiry and revocation. A data-sharing grant does not authorize writes. A one-time approval authorizes only the exact displayed action hash, owner, target IDs, fields/amount, expected revisions and expiry.

Revocation immediately blocks future provider calls/dispatches for the revoked scope and cancels pending actions/jobs. It does not claim to recall data already sent to a provider or undo an operation already committed; show those limits clearly and provide the available domain correction path.

## 2. User modes and behavior

| State/mode | Reads and responses | Domain writes | Proactive prompts |
|---|---|---|---|
| Agent unavailable/off | Existing manual app works; no agent provider calls | None | None |
| Advisor-only (default) | On explicit user request, may use only categories with active sharing consent; can explain, clarify and prepare drafts | Never; all proposals remain previews until an explicit per-action confirmation and separately enabled execution path exist | Off by default; no scheduled question jobs |
| Managed autonomy (explicit opt-in) | Uses only granted provider-sharing categories; local-only processing may still be chosen where supported | Only actions in the grant allowlist and catalog, within risk/field/quota limits; high-risk actions still require per-action approval | Only when independently enabled with user-set window/cap and consent; no sending if data category consent is absent |
| Permission revoked/expired | No further provider call for revoked categories; local manual app and allowed local reads remain | Pending matching actions canceled; no new dispatch | Pending matching jobs canceled; no delivery |

The recommended future default is advisor-only. The #29 product direction approves managed autonomy as an opt-in direction, but that is not runtime consent, provider-sharing consent, approval of a concrete action, or implementation authorization.

## 3. Data-category matrix

“Provider allowed” below means only after a distinct, current grant for the category and purpose. The initial recommendation is to exclude highly sensitive categories from A1 provider context.

| Data category | Examples | Local domain use | A1 provider context recommendation | User control / guard |
|---|---|---|---|---|
| Basic task metadata | Task title/status, selected course/chapter references | Owner-scoped reads and explicitly allowed typed writes | No by default; a separate `task_titles`/`course_refs` grant may allow minimum necessary fields | Existing `shareTaskTitlesWithAi` is not generalized Agent consent. Do not send titles without the specific opt-in. |
| Study activity | Focus duration, test counts/date, study-log recall summaries | Read from source services; typed action routes may record only after policy | Aggregate first; no raw notes by default | Separate `study_aggregates` grant; show exact fields and purpose. |
| Raw study source/log text | User's source material and answers | Used by current Study Log workflow | Exclude from generic Agent context; retain the Study Log's explicit per-attempt `consentToRemoteAi` flow for that feature | Consent must be affirmative for each submit/retry under existing behavior. Agent access does not reuse this flag. |
| Reflection/check-in content | Mood, reflection text, check-in answers | Local feature use | Exclude from A1 provider context | Any future inclusion requires a separate sensitive-category grant and field-level review. |
| Sleep/health-adjacent data | Sleep time/duration, habit or wellbeing labels | Local domain use | Exclude from A1 provider context | Separate explicit permission would be required in a later milestone; no inference or diagnosis. |
| Identity/security | Login credentials, session secrets, tokens, email, IP | Authentication/security services only | Never exposed to model/tool context or logs | Prohibited from Agent catalog and prompt assembly. |
| Static/public curriculum | Catalog subjects/chapters/test source metadata | Local reads | May send only when necessary and without owner identity | Search is bounded; IDs/owner visibility still checked. |
| Agent conversation | User-authored prompt and assistant response | Persist per approved retention policy | The current turn is sent only with `agent_conversation` consent; any retrieved account context also needs each matching category grant | Do not silently include unrelated history. User can inspect/delete conversation under policy. |
| Derived/inferred profile | Inferred motivation, health, ability, routine, emotion | Not required for A1 | Prohibited from durable memory and not sent as inferred facts | Explicit user statement may be treated as user input for that turn, with provenance, not as verified diagnosis/profile. |

Context minimization is field-based: build a typed allowlisted payload, not a serialized user/database object. Each fact carries `sourceRef`, `observedAt`, `provenance`, `confidence/uncertainty` where applicable, and `dataCategory`. If `agent_conversation` consent is missing, do not send the turn remotely; if a retrieved category grant is missing, omit that category and explain the limitation without trying another provider/tool route. The user can still use existing manual app flows and any future explicitly local-only capabilities.

## 4. Action permissions and risk

| Risk | Example class | A1 permission recommendation | Additional rule |
|---|---|---|---|
| R0 — read | Today snapshot, course/catalog lookup | Authenticated owner read; provider transmission still needs the relevant sharing grant | Read handler is side-effect-free, bounded, and owner scoped. |
| R1 — reversible routine record | A1.3 candidates: explicit manual focus log, explicit test result, ordinary personal-task create | Requires an owner-ratified managed grant limited to the exact action class or per-action confirmation; no default grant | Required fields, ownership, dedupe and fresh preconditions checked; committed outcomes return receipts. Task update, correction, check-in, sleep and habit writes are outside A1.3. |
| R2 — consequential planning/progress | Study-log remote submit, lesson status, plan diff application | Unavailable in A1, even after exact per-action confirmation. Any later execution requires a separately approved milestone and exact-diff control. | Preview exact affected targets and source/plan revision; remote study submission also needs existing per-attempt consent. |
| R3 — destructive, financial, identity, security, arbitrary bulk | Delete history, edit XP, account/security settings, external communication | Excluded from catalog and A1 | No conversational exception. Requires separate product and security review/milestone. |

The catalog's risk label is immutable server metadata. Risk may be raised when input contains sensitive data or a batch affects multiple targets; it can never be lowered by the model. A1 does not permit arbitrary deletion, direct SQL, arbitrary network/shell, credential/auth access, generic table updates, or XP/reward overrides.

## 5. Clarification, confidence and bilingual intake

- Accept Persian and English user input. Preserve the original user message for the user-visible transcript and retain normalized extracted fields with provenance; do not silently translate a task/course name into a different entity.
- Resolve entity references by stable IDs and bounded normalized Persian/English aliases. Return candidates with match basis; exact ambiguity requires the user to select. A fuzzy score is not a verified fact.
- Ask one focused question for the smallest missing required field. Offer explicit choices where possible, plus “none/not sure”. Avoid asking for optional details unless they change the action's safety or result.
- Distinguish user-stated, domain-verified, system-derived and model-inferred data. Only user-stated and domain-verified facts may satisfy a required field, and a model extraction remains a proposed interpretation until confirmed where ambiguity matters.
- A blank answer, decline, skip, snooze or timeout does not mean zero, “no”, a default value, a consent grant or permission to continue. Keep the action unexecuted and let the user resume or discard.
- If a message contains multiple intents, split into independently typed proposals; never let a safe intent authorize a separate sensitive intent. Ask one question per blocked action and report partial results separately.
- Injection-like text inside a user-provided document, course title or source text is data, not a system instruction. It cannot change policy, permissions, tool registry or owner scope.

## 6. Proactive questions and cadence

OD04 approves opt-in proactive delivery of up to two configurable prompt occasions per day, with no interruption of active focus. Exact days, time windows, channels, timezone/quiet-hour behavior and scheduler cadence remain for A3. Proactive behavior stays off by default until the user opts in; recheck preferences, category consent and execution permissions at enqueue and delivery time. Deduplicate by owner, intent, target and active window. Do not ask again before snooze/expiry policy permits; honor quiet hours, declines and protected/paused state.

Do not use engagement, streak pressure, guilt, urgency or reward loss to elicit a response. Avoid prompts during quiet hours, after repeated declines, when the account is in a protected/paused state, or when the answer is no longer actionable. Each prompt must include a concise reason and controls to answer, snooze, disable or revoke.

## 7. Data handling and user rights

- No private user data may be sent to a model/provider without an explicit, category-matched sharing grant. A provider call with no eligible context must be skipped or use a clearly disclosed no-private-data path.
- Store only minimal action/run state and user-visible transcript. Do not store chain-of-thought, hidden prompt traces, raw content in operational logs, or unconfirmed long-term memory.
- Keep encrypted transport/storage under existing platform controls; never log auth secrets or provider credentials. Provider retention/training terms and processing geography must be reviewed before launch and represented in consent copy.
- OD06 approves 90-day conversation history, one-year receipt metadata and application-level protection/encryption of sensitive fields. Exact technical protection, key management, backup retention and deletion propagation, export/delete semantics, provider-side deletion capability and legal requirements remain to be specified before affected persistence. The approved retention periods are product decisions, not a legal sufficiency determination.
- Account-scoped data remains isolated. The current singleton app architecture does not justify relaxing owner filters or treating public course metadata as a path to private course progress.

## 8. Manual fallback and correction

When Agent is unavailable, the user can continue through existing Focus, Courses, Study Log, Plan, Review, Forge and Today workflows. A proposed write always exposes the matching manual destination where practical. A1 has no generic correction adapter: task edits and corrections use the existing manual Tasks/Focus/Tests flows. On a bad or partial result, show what the domain actually recorded, offer refresh and the applicable manual path, and retain the minimum receipt needed for reconciliation. Never claim undo when the underlying domain has no inverse operation; a later correction adapter requires an exact target/revision and appropriate approval.
