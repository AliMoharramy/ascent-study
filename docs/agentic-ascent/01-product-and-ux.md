# 01 — Product requirements and UX specification

**Status:** Proposed; references RFC-001. Requirements use stable P/UX IDs for subsequent issues.

## Product intent

The user reports goals, accomplishments, observations or changes in natural language. Archie takes responsibility for interpreting, finding the correct entities, choosing appropriate actions, executing permitted operations, asking targeted follow-ups and showing verifiable outcomes. The user is not required to know which screen stores each fact. Existing pages remain fully usable without AI. The target is a personal study operating system, not a general-purpose assistant, therapist or replacement for domain rules.

### Goals and non-goals

P01 reduce logging/navigation effort; P02 collect missing daily information proactively; P03 connect study, practice, review, tasks and planning; P04 retain ownership and transparent correction; P05 maintain useful behavior without AI/provider access; P06 adapt plans within explicitly granted constraints. Do not introduce automatic claims of mastery, invented study duration, hidden score manipulation, autonomous deletion, unrestricted internet browsing, OS control, generic multi-agent marketplace, social sharing, or exam-answer cheating. Voice and desktop capture are later increments, not prerequisites.

### Personas and jobs

Primary: individual student studying for an exam, balancing classes, focus sessions, revision, practice and wellbeing. Secondary operational persona: owner debugging or correcting an agent action. Current upstream is a personal/single-account-oriented app; design every new record and read with owner scoping, without promising a multi-tenant SaaS conversion. Jobs: report multiple facts in one message, recover context from earlier messages, find the next useful activity, delegate clerical work, adjust today when circumstances change, close the day without repetitive questionnaires, and inspect what was recorded.

## Information architecture (UX01–UX09)

| Surface | Change | Retain |
|---|---|---|
| Today | Compact Archie entry point, one next action, pending question count, recent execution receipts; questions appear in context | Phase 1 action-first layout, visible Start/Resume, existing overview/agenda/review queues |
| Archie workspace (proposed /archie) | Persistent conversation, input/composer, context links, structured tool-result cards, approval inbox, drafts, follow-ups | Manual navigation; no mandatory chat |
| Global app shell | Accessible quick-capture affordance on desktop/mobile, optional shortcut that never steals typing/focus | Existing navigation, focus keyboard guards |
| Focus / fullscreen | Optional post-session question or handoff; never interrupt running/paused timer | Shared server-owned session, block thresholds, widget compatibility |
| Study Log | Show agent-created entries via normal history; draft and review consent states; source/receipt link where safe | Existing retry, fixed recalls, explicit per-attempt remote consent |
| Courses / Plan | Entity disambiguation and before/after plan proposal cards; open original record | Lesson tracking, capacity/triage, prerequisite rules |
| Forge / test logging | Explicit practice facts, candidate learning gaps, suggested review or error draft | Adaptive vs fixed queues, error taxonomy, actual review actions |
| Check-in / Review / Life | Conversational questions update only answered fields; missing/skipped states visible | Existing forms, edit windows, sleep/habit mechanics |
| Settings | Separate AI data-sharing, allowed actions, question cadence, quiet hours, budget and pause controls | Global AI-off and existing privacy settings |

Do not create a second timer or duplicate dominant Today cards. Archie panel on Today is smaller than the full workspace; avoid modal interruptions and a persistent overlay covering mobile controls. Proposed routes and layout require owner ratification; no visual mockups are required by this RFC.

### Workspace behavior (UX10–UX15)

- Header: Archie identity, working scope (current Game Day), mode indicator, access to settings and activity history.
- Composer accepts Persian, English and mixed scripts, multiline text and corrections; Enter/Shift+Enter behavior documented and accessible; send only on deliberate action. Dictation/attachments deferred; if added, transcription preview and data-sharing scope are required.
- Message stream distinguishes user fact, agent question, proposal, executing, saved, partial success, rejected, failed/unknown and canceled states. Token streaming is never a receipt. Preserve input and draft after reconnect.
- Action card: human title, destination (Focus/Tests/etc.), exact field values, date/timezone, affected record, fact provenance, consent/approval reason, status, record link. No model chain-of-thought displayed; short evidence-based rationale only.
- Approval card: exact diff and consequences, Approve / Edit / Decline, expiration, stale state and refresh behavior. A changed payload requires fresh approval. No blanket approval of an opaque batch.
- Receipt card: show only committed records as saved; distinguish queued AI evaluation from a created Study Log or generated reviews. Show partial result and retry only unresolved actions. Correction navigates to safe edit or a compensating operation, not a fabricated universal Undo.
- Pending questions: answer inline, skip, snooze, stop asking this kind of question; allow direct text answers and manual form entry; resolve when matching data appears elsewhere. On mobile show at most one dominant question per surface.
- History: show chronological runs and receipts, filter unresolved/needs approval, inspect linked records. Respect retention/deletion and avoid exposing raw tool payloads to unnecessary surfaces.

## End-to-end journeys

J01 Multi-intent capture: “۴۵ دقیقه درخت‌ها خوندم، ۲۰ تست، ۱۴ درست، ۴ غلط، ۲ نزده، AVL هنوز برام مبهمه.” Resolve course/chapter against catalog, search current and recent focus sessions, avoid duplicate time, validate test sum and required fields, store unambiguous facts under permission, save unresolved facts as draft, ask one targeted question if necessary. A reported weakness is not a proven incorrect question or mastery score. Return per-action receipts. If Study Log analysis would send private text, ask for separate consent; do not fabricate schedule.

J02 Ambiguous entity: “درس دیروزم رو کامل کردم.” Resolve against dated activity and course IDs; if multiple plausible lessons, present candidates with subject/date, allow “none of these”; do not mutate lesson status before selection. If user reports only study, do not interpret as completed lesson.

J03 Explicit request: “برای فردا ۳۰ دقیقه مرور AVL بذار.” Resolve subject and intended review type; create ordinary task under grant, or propose existing review rescheduling if applicable. Never generate a conflicting duplicate fixed recall. Show tomorrow as resolved Game Day and date.

J04 Correction: “نه، ۴۰ دقیقه بود نه ۴۵.” Locate previous receipt, compare version and original record, preview correction impact, execute supported edit or compensating domain command only with appropriate approval. No silent rewriting of historical events or duplicate XP.

J05 Existing timer: user reports “الان یک ساعت شبکه خوندم” while an active session exists. Match time/subject/window and ask if distinct activity when uncertain. Do not stop the timer or add overlapping manual focus automatically. User chooses whether to keep active session, log separate nonoverlapping activity, or correct.

J06 Daily availability: “امروز عصر کلاس دارم و فقط دو ساعت وقت دارم.” Persist supported dated capacity exception only when explicit and granted; respect protected Core, due review, Rest Day and Final Ascent rules. Offer diff for material weekly changes. Never change syllabus or quotas based on a single inferred preference.

J07 Morning: show brief based on existing plan, due reviews, prior known answers; ask only relevant unknowns. If sleep already logged, skip it. If user declines, carry on using known facts and mark missing, not zero. Respect timezone, rollover, snooze, quiet hours and notification opt-in.

J08 Evening: obtain missing energy/blocker/reflection information; merge rather than erase fields; separate Check-in and Nightly Review status. A completed reflection is not day-close; no automatic penalties, reward claim or streak mutation. If answer is “هیچی نمی‌خوام بگم”, mark skipped and stop nudges for the window.

J09 Provider failure: show manual controls, preserve locally retained draft according to privacy policy, show what was and wasn't saved, allow retry only after reconciliation; never claim a provider response equals a committed record.

J10 Offline/manual: user can keep using Today, Focus, Review and logging forms. On return, refresh agent context and resolve questions already answered. Agent disabled means no provider calls or proactive agent jobs; domain features continue.

## Daily conversation behavior (P07–P12)

Morning window relative to configured Game Day: brief + up to two high-value questions (e.g., sleep and availability, only if missing). Midday: event-triggered question when needed, not periodic interrogation; ask after meaningful session completion if no matching notes/results and only if opted in. Evening: during final six elapsed hours before boundary, surface at most two missing reflection topics. Weekly: summarize reliable aggregates and offer a bounded adjustment, not autonomous replan. Initial recommended cap: two proactive conversational prompts/day, each up to two questions; explicit user conversation is separate. Respect existing reminder caps and delivery policy; never exceed combined limits. If scheduler cannot meet a chosen time, surface next-visit question instead of promising exact delivery. No question required to unlock rewards. Follow-ups expire or defer at Game Day rollover; historical updates require explicit date and edit eligibility.

Question state distinguishes unknown, known, not applicable, declined, snoozed, stale; confidence alone cannot make unknown into known. Question selection uses deterministic field definitions and relevance, LLM may phrase them naturally but not invent mandatory fields. A question only persists if needed for user intent or high-value opted-in check-in.

## Design system and accessibility

UX16 reuse Cream/Night tokens, typography, Archie mascot settings, Calm Mode and existing component conventions. UX17 preserve responsive layout at 390x780/844/900, 768x900 and 1280x900; no horizontal overflow, composer accessible above mobile keyboard, no keyboard traps; keep focus timer first viewport discoverable. UX18 support bidirectional text via direction-aware blocks, locale-aware date/digit normalization with original preserved; test Persian long strings and mixed English IDs. UX19 semantic buttons/links, labelled controls, keyboard Tab/Enter/Space, visible focus, screen-reader status summaries without token-by-token live noise, WCAG 2.2 AA contrast targets, reduced motion and no color-only status. UX20 avoid guilt, coercion, diagnoses, fabricated encouragement or claims of certainty. Explain what is missing and allow “not now”.

## UX acceptance

For J01–J10, show actual rendered behavior and server state in both themes. A user must be able to identify what changed, where, why, and how to correct it without opening a debugging console. No duplicate saved actions, no false success, no unauthorized mutation, no mandatory chat, no forced completion of daily questions. Test all approval, pending, failure, offline and revoked-permission states. Phase 3 polish (compactness, disclosure, loading/empty states) is absorbed into this proposed experience rather than delivered as another unrelated redesign.

