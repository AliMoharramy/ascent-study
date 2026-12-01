# Today V2 contextual intelligence

Today now shows one deterministic, voluntary next step from the current owner-scoped server projection. The resolver lives in `src/domain/nextBestAction.ts`; it does not write to the database or change quest, day-close, review, or reward lifecycle state.

## Recommendation order

1. Keep a running focus session in control, or resume a paused session.
2. Represent an existing Game Day close record and point to any unsaved reflection step.
3. Respect Rest Day without adding a study obligation.
4. Offer a next step after an explicitly confirmed, persisted focus completion.
5. In the final six elapsed hours before the configured Game Day boundary, prompt for the first unsaved reflection step. Check-in and nightly review are independent.
6. Show due adaptive Forge reviews and fixed Study Log recalls with their separate counts.
7. During Final Ascent, recommend the review-only kit when no review is due.
8. Suggest Core progress toward the Standard primary target when it is still open.
9. Recommend an eligible Comeback or another unfinished primary daily priority before optional Core Stretch.
10. Offer Core Stretch as an optional bonus only after primary priorities are complete, then a neutral choice.

The late-day window is computed from the Game Day start and end instants in the configured time zone. This keeps the interval six elapsed hours through daylight-saving transitions. A time that no longer maps to the page's Game Day asks for refreshed context.

Unavailable or invalid required counts do not become a zero-work recommendation. Quest tiers are presented as **unstarted / in progress**, **Seed minimum achieved**, **Standard primary target achieved**, and **Stretch optional bonus achieved**. The close-day summary counts only work below the Standard primary target; a Standard-complete quest is not described as unfinished because Stretch remains available. Comeback guidance stays ahead of optional Stretch. Baseline copy is about observing and logging; Rest Day, Stretch, and all suggested follow-ups remain optional. Final Ascent never recommends new material.

## Completion confirmation

The focus API returns a completion receipt only for an owner's exact, persisted, ended, nonmanual session. The receipt includes the session ID, kind, recorded minutes, Game Day, end time, and whether the selected task was actually completed. Today uses this explicit response, or a retry-safe owner-scoped lookup of that exact session after an ambiguous request. Timer polling by itself cannot create a completion prompt. The panel names the recorded focus kind and duration, and mentions task completion only when the receipt confirms it.

The prompt covers all six focus kinds and offers existing routes and controls. It remains in the current client view until dismissed or superseded by a new session or Game Day change. A receipt cannot clear a different open session, and delayed synchronization results are checked against the action revision, current session identity, and Game Day. Fullscreen focus transfers a confirmed receipt to Today through a one-use, window-scoped handoff; Today accepts it only when its Game Day matches and no newer session is present during destination hydration. A full browser reload clears the client-only prompt and handoff.

Fullscreen Focus intentionally presents its compact completion receipt immediately, without loading Today’s full recommendation context. This is immediate confirmation of recorded work, not a Today priority recommendation. The existing actions remain voluntary; opening Study Log, Forge, or test logging does not create an entry automatically. After navigation, Today recomputes its mode-aware recommendation: Rest Day, reflection timing, due reviews, and Final Ascent policy can take precedence over the recent receipt.

## Reflection status

Today reads only the existence of the current user's check-in and nightly-review records. It does not fetch or display reflection text in the suggestion. The close-day summary reports recorded focus, open eligible tasks, and Quest Board / Vault readiness. Saving either reflection refreshes those statuses without closing a day or changing its lifecycle.

## Verification coverage

`src/domain/nextBestAction.test.ts` covers precedence, unavailable context, all focus kinds, mode constraints, independent reflection states, and the six-hour Game Day boundary including daylight-saving days. `src/server/today-reflection.pg.test.ts` covers owner- and date-scoped status reads. The Today V2 browser regression script covers timer synchronization and Today interactions; contextual cases are added alongside this change.
