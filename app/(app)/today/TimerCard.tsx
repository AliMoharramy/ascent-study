"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type {
  TodayRecommendation,
  TodayRecommendationContext,
  CurrentFocus,
  FocusCompletionContext,
} from "@/domain/nextBestAction";
import { resolveTodayRecommendation } from "@/domain/nextBestAction";
import type { FocusCompletionReceipt, FocusView } from "@/server/focus";
import { formatClock } from "@/domain/timer";
import { FOCUS_KIND_OPTIONS, focusKindLabel, type FocusKind } from "@/domain/focus";
import { apiFetch, requestId } from "@/ui/client";
import { Chip, cx, Eyebrow } from "@/ui/components";
import { Icon } from "@/ui/icons";
import { DisclosureAffordance } from "@/ui/DisclosureAffordance";
import { useFocusBlockCompletion, type FocusBlockResult } from "@/ui/useFocusBlockCompletion";
import { isInteractiveShortcutTarget } from "@/ui/keyboard";
import { takeFocusCompletion } from "@/ui/focusCompletionTransfer";
import { TodayGuidance } from "./TodayGuidance";

type Subject = { id: string; nameEn: string; nameFa: string };

export type CoreQuest = {
  id: string;
  title: string;
  tiers: Record<"seed" | "standard" | "stretch", string>;
  target: { metric: string; seed: number; standard: number; stretch: number };
  chapterId: string | null;
  subjectId: string | null;
  tierDone: "seed" | "standard" | "stretch" | null;
  progress: number;
};

function sessionKey(session: FocusView | null): string | null {
  return session ? `${session.id}:${session.status}` : null;
}

function snapshotIsCurrentEnough(
  current: FocusView | null,
  incoming: FocusView | null,
  serverNow?: string,
): boolean {
  if (!current || incoming?.id === current.id) return true;
  const currentStart = Date.parse(current.startedAt);
  const incomingStart = incoming ? Date.parse(incoming.startedAt) : Date.parse(serverNow ?? "");
  return !Number.isFinite(currentStart) || !Number.isFinite(incomingStart) || incomingStart >= currentStart;
}

/**
 * HeroFocusCard + focus timer (F-LOG-01). Time comes from the server: we store the offset between server and
 * client clocks and render elapsed = server elapsed + local delta. Refresh/closing the tab loses nothing.
 */
export function TimerCard({
  className,
  subjects,
  initial,
  initialRecordedMinutesToday,
  core,
  mascots = true,
  recommendationContext,
}: {
  className?: string;
  subjects: Subject[];
  initial: FocusView | null;
  initialRecordedMinutesToday: number;
  core?: CoreQuest | null;
  mascots?: boolean;
  recommendationContext: TodayRecommendationContext;
}) {
  const router = useRouter();
  const [session, setSession] = useState<FocusView | null>(initial);
  const [recommendationSession, setRecommendationSession] = useState<(CurrentFocus & { id: string }) | null>(
    () =>
      initial && initial.status !== "ended"
        ? { id: initial.id, status: initial.status, kind: initial.kind }
        : null,
  );
  const [subjectId, setSubjectId] = useState<string>(
    initial?.subjectId ?? core?.subjectId ?? subjects[0]?.id ?? "",
  );
  const [kind, setKind] = useState<FocusKind>(initial?.kind ?? "video");
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [completion, setCompletion] = useState<FocusCompletionReceipt | null>(null);
  const [recommendationNow, setRecommendationNow] = useState(recommendationContext.now);
  const [idleAsk, setIdleAsk] = useState<number | null>(null);
  const lastActive = useRef(Date.now());
  const idleWarning = useRef<{ sessionId: string; revision: number } | null>(null);
  const completedSessionIds = useRef(new Set<string>());
  const currentSessionRef = useRef(initial);
  const observedGameDay = useRef(recommendationContext.gameDay);
  const observedRecordedMinutes = useRef(initialRecordedMinutesToday);
  const sessionActionRevision = useRef(0);
  const syncInFlight = useRef(false);
  const actionInFlight = useRef(false);
  const anchor = useRef<{ client: number; elapsed: number } | null>(
    initial ? { client: Date.now(), elapsed: initial.elapsedMs } : null,
  );

  const apply = useCallback((v: FocusView | null) => {
    if (sessionKey(currentSessionRef.current) !== sessionKey(v)) sessionActionRevision.current += 1;
    if (currentSessionRef.current?.id !== v?.id) {
      idleWarning.current = null;
      setIdleAsk(null);
      lastActive.current = Date.now();
    }
    currentSessionRef.current = v;
    setSession(v);
    setRecommendationSession((previous) => {
      const next = v && v.status !== "ended" ? { id: v.id, status: v.status, kind: v.kind } : null;
      return previous?.id === next?.id && previous?.status === next?.status && previous?.kind === next?.kind
        ? previous
        : next;
    });
    if (v) setCompletion(null);
    if (v) setKind(v.kind);
    anchor.current = v ? { client: Date.now(), elapsed: v.elapsedMs } : null;
  }, []);

  const showCompletion = useCallback(
    (receipt: FocusCompletionReceipt) => {
      const currentSession = currentSessionRef.current;
      if (
        receipt.gameDay !== recommendationContext.gameDay ||
        completedSessionIds.current.has(receipt.sessionId) ||
        (currentSession && currentSession.id !== receipt.sessionId)
      )
        return false;
      completedSessionIds.current.add(receipt.sessionId);
      sessionActionRevision.current += 1;
      apply(null);
      setCompletion(receipt);
      return true;
    },
    [apply, recommendationContext.gameDay],
  );

  const resolvedRecommendation = useMemo(() => {
    const recentCompletion: FocusCompletionContext | null = completion
      ? {
          sessionId: completion.sessionId,
          kind: completion.kind,
          gameDay: completion.gameDay,
          minutes: completion.minutes,
          taskAutoCompleted: completion.taskAutoCompleted,
        }
      : null;
    return resolveTodayRecommendation({
      ...recommendationContext,
      now: recommendationNow,
      session: {
        state: "available",
        value: recommendationSession
          ? { status: recommendationSession.status, kind: recommendationSession.kind }
          : null,
      },
      completion: recentCompletion,
    });
  }, [recommendationContext, recommendationNow, recommendationSession, completion]);

  useEffect(() => {
    if (session?.status !== "running") return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [session?.status]);

  useEffect(() => {
    observedRecordedMinutes.current = initialRecordedMinutesToday;
  }, [initialRecordedMinutesToday]);

  // Keep the website and native widget on the same server-owned session. Refresh projections only when
  // persisted recorded focus changes; live elapsed time never triggers a route refresh.
  const syncFocus = useCallback(async () => {
    if (syncInFlight.current) return;
    syncInFlight.current = true;
    const sessionRevision = sessionActionRevision.current;
    const requestSessionKey = sessionKey(currentSessionRef.current);
    const requestGameDay = observedGameDay.current;
    try {
      const r = await apiFetch<{
        session: FocusView | null;
        todayRecordedMinutes?: number;
        serverNow?: string;
        gameDay?: string;
      }>("/api/focus").catch(() => null);
      if (!r) return;
      const requestIsCurrent =
        sessionRevision === sessionActionRevision.current &&
        requestGameDay === observedGameDay.current &&
        requestSessionKey === sessionKey(currentSessionRef.current);
      if (!requestIsCurrent) return;
      if (r.gameDay && r.gameDay !== requestGameDay) {
        observedGameDay.current = r.gameDay;
        sessionActionRevision.current += 1;
        setCompletion(null);
        router.refresh();
        return;
      }
      if (!snapshotIsCurrentEnough(currentSessionRef.current, r.session, r.serverNow)) return;
      apply(r.session);
      if (r.serverNow) setRecommendationNow(r.serverNow);
      if (
        typeof r.todayRecordedMinutes === "number" &&
        r.todayRecordedMinutes !== observedRecordedMinutes.current
      ) {
        observedRecordedMinutes.current = r.todayRecordedMinutes;
        router.refresh();
      }
    } finally {
      syncInFlight.current = false;
    }
  }, [apply, router]);

  useEffect(() => {
    const poll = setInterval(() => void syncFocus(), 30_000);
    const onVis = () => {
      if (document.visibilityState === "visible") void syncFocus();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [syncFocus]);

  const elapsed =
    session && anchor.current
      ? anchor.current.elapsed + (session.status === "running" ? now - anchor.current.client : 0)
      : 0;

  const reconcileCompletion = useCallback(
    async (sessionId: string) => {
      const sessionRevision = sessionActionRevision.current;
      const requestSessionKey = sessionKey(currentSessionRef.current);
      const requestGameDay = observedGameDay.current;
      const r = await apiFetch<{
        session: FocusView | null;
        completion?: FocusCompletionReceipt | null;
        serverNow?: string;
        gameDay?: string;
      }>(
        `/api/focus?sessionId=${encodeURIComponent(sessionId)}`,
      ).catch(() => null);
      if (!r) return false;
      if (
        sessionRevision !== sessionActionRevision.current ||
        requestGameDay !== observedGameDay.current ||
        requestSessionKey !== sessionKey(currentSessionRef.current)
      )
        return false;
      if (r.gameDay && r.gameDay !== requestGameDay) {
        observedGameDay.current = r.gameDay;
        sessionActionRevision.current += 1;
        setCompletion(null);
        router.refresh();
        return false;
      }
      if (!snapshotIsCurrentEnough(currentSessionRef.current, r.session, r.serverNow)) return false;
      if (r.session) {
        apply(r.session);
        return false;
      }
      if (currentSessionRef.current?.id === sessionId) apply(null);
      return r.completion ? showCompletion(r.completion) : false;
    },
    [apply, router, showCompletion],
  );

  const showBlockSuccess = useCallback(
    async (result: FocusBlockResult) => {
      const sessionId = result.completion?.sessionId ?? result.session?.id;
      if (sessionId) await reconcileCompletion(sessionId);
      await syncFocus();
    },
    [reconcileCompletion, syncFocus],
  );

  const syncEndedBlock = useCallback(() => {
    void syncFocus();
  }, [syncFocus]);
  const blockCompletion = useFocusBlockCompletion(session, elapsed, showBlockSuccess, syncEndedBlock);

  useEffect(() => {
    observedGameDay.current = recommendationContext.gameDay;
    setRecommendationNow(recommendationContext.now);
    setCompletion((current) => (current?.gameDay === recommendationContext.gameDay ? current : null));
  }, [recommendationContext.gameDay, recommendationContext.now]);

  useEffect(() => {
    const receipt = takeFocusCompletion();
    if (receipt && receipt.gameDay === recommendationContext.gameDay) showCompletion(receipt);
  }, [recommendationContext.gameDay, showCompletion]);

  async function act(
    action: "start" | "pause" | "resume" | "stop" | "discard",
    extra: { surge?: boolean } = {},
  ) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    const previousSessionId = currentSessionRef.current?.id;
    const actionRevision = ++sessionActionRevision.current;
    setBusy(true);
    setError(null);
    if (action === "start") setCompletion(null);
    try {
      const selectedCore = core && (!core.subjectId || core.subjectId === subjectId) ? core : null;
      const r = await apiFetch<{
        session: FocusView | null;
        blockCompleted?: boolean;
        taskAutoCompleted?: boolean;
        completion?: FocusCompletionReceipt | null;
      }>("/api/focus", {
        body:
          action === "start"
            ? {
                action,
                subjectId: subjectId || null,
                chapterId: selectedCore?.chapterId ?? null,
                taskSource: selectedCore ? "Today" : null,
                taskId: selectedCore?.id ?? null,
                taskTitle: selectedCore?.title ?? null,
                kind,
                surge: !!extra.surge,
                clientRequestId: requestId(),
              }
            : { action, expectedSessionId: previousSessionId },
      });
      if (sessionActionRevision.current !== actionRevision) return;
      sessionActionRevision.current += 1;
      if (r.completion) {
        await reconcileCompletion(r.completion.sessionId);
        void syncFocus();
        return;
      }
      if (r.blockCompleted && r.session) {
        await showBlockSuccess({ ...r, blockCompleted: true, taskAutoCompleted: !!r.taskAutoCompleted });
        return;
      }
      if (action === "stop" || action === "discard") {
        if (previousSessionId) await reconcileCompletion(previousSessionId);
        void syncFocus();
      } else apply(r.session);
    } catch (e) {
      if (sessionActionRevision.current !== actionRevision) return;
      sessionActionRevision.current += 1;
      if (
        previousSessionId &&
        (action === "stop" || action === "discard") &&
        (await reconcileCompletion(previousSessionId))
      ) {
        setError(null);
        void syncFocus();
        return;
      }
      await syncFocus();
      setError((e as Error).message);
    } finally {
      actionInFlight.current = false;
      setBusy(false);
    }
  }

  const handleRecommendationAction = useCallback(
    (target: TodayRecommendation["target"]) => {
      if (target === "tests") {
        window.dispatchEvent(new Event("ascent:focus-tests"));
        return;
      }
      if (target === "checkin" || target === "nightly-review") {
        const details = document.querySelector<HTMLDetailsElement>("#today-close");
        if (details) details.open = true;
        requestAnimationFrame(() => {
          const section = document.getElementById(
            target === "checkin" ? "today-checkin" : "today-nightly-review",
          );
          const focusable =
            target === "checkin" ? section?.querySelector<HTMLElement>('button[role="radio"]') : section;
          section?.scrollIntoView({ block: "center" });
          focusable?.focus({ preventScroll: true });
        });
        return;
      }
      if (target === "quick-actions") {
        const section = document.getElementById("today-quick-actions");
        const focusable = section?.querySelector<HTMLElement>("a, button");
        section?.scrollIntoView({ block: "center" });
        focusable?.focus({ preventScroll: true });
        return;
      }
      if (target === "refresh-today") router.refresh();
    },
    [router],
  );

  // idle detection (F-LOG-07): no interaction for 5 min → "Still there?"; no answer in 60 s → paused (idle)
  useEffect(() => {
    if (session?.status !== "running") {
      idleWarning.current = null;
      setIdleAsk(null);
      lastActive.current = Date.now();
      return;
    }
    const expectedSessionId = session.id;
    const mark = () => {
      if (currentSessionRef.current?.id === expectedSessionId) lastActive.current = Date.now();
    };
    const evs = ["mousemove", "keydown", "pointerdown", "scroll", "touchstart"];
    evs.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    const t = setInterval(async () => {
      const currentSession = currentSessionRef.current;
      if (!currentSession || currentSession.id !== expectedSessionId || currentSession.status !== "running") return;
      const idleFor = Date.now() - lastActive.current;
      if (idleAsk === null && idleFor > 5 * 60_000) {
        idleWarning.current = { sessionId: expectedSessionId, revision: sessionActionRevision.current };
        setIdleAsk(Date.now());
      }
      if (idleAsk !== null && Date.now() - idleAsk > 60_000) {
        setIdleAsk(null);
        const warning = idleWarning.current;
        idleWarning.current = null;
        if (
          !warning ||
          warning.sessionId !== expectedSessionId ||
          currentSessionRef.current?.id !== warning.sessionId ||
          sessionActionRevision.current !== warning.revision
        )
          return;
        const r = await apiFetch<{ session: FocusView | null }>("/api/focus", {
          body: { action: "idle", expectedSessionId: warning.sessionId },
        }).catch(() => null);
        if (
          r &&
          warning.revision === sessionActionRevision.current &&
          currentSessionRef.current?.id === warning.sessionId &&
          snapshotIsCurrentEnough(currentSessionRef.current, r.session)
        )
          apply(r.session);
      }
    }, 5000);
    return () => {
      evs.forEach((e) => window.removeEventListener(e, mark));
      clearInterval(t);
    };
  }, [session?.id, session?.status, idleAsk, apply]);

  // keyboard: Space = start/pause/resume (when not typing)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.code !== "Space" ||
        e.repeat ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        isInteractiveShortcutTarget(e.target) ||
        document.querySelector("dialog[open]")
      )
        return;
      e.preventDefault();
      if (actionInFlight.current) return;
      if (!session) void act("start");
      else if (session.status === "running") void act("pause");
      else void act("resume");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const running = session?.status === "running";
  const subj = subjects.find((s) => s.id === (session?.subjectId ?? subjectId));
  return (
    <section
      className={cx(
        "card relative flex min-h-[280px] flex-col gap-4 overflow-hidden border-s-4 border-yellow",
        className,
      )}
      aria-label="Focus session"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Eyebrow>Focus session</Eyebrow>
          <h2 className="mt-1 font-display text-title-l uppercase leading-tight">
            {session ? "Session in progress" : "Ready when you are"}
          </h2>
          {session?.taskTitle && (
            <p className="mt-1 break-words text-body-s font-bold text-muted" dir="auto">
              Working on: {session.taskTitle}
            </p>
          )}
          {subj && (
            <p className="mt-1 break-words text-body-s text-muted" dir="auto">
              {subj.nameEn} · <span lang="fa">{subj.nameFa}</span>
            </p>
          )}
          {!session?.taskTitle && !subj && <p className="mt-1 text-body-s text-muted">Independent session</p>}
        </div>
        {session && (
          <div className="flex shrink-0 flex-wrap justify-end gap-2">
            <Chip tone="surface">{focusKindLabel(session.kind)}</Chip>
            <Chip tone="surface" icon={running ? "bolt" : "pause"}>
              {running ? "Running" : "Paused"}
            </Chip>
          </div>
        )}
      </div>

      {!session && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            id="focus-start"
            aria-describedby={
              resolvedRecommendation.target === "focus-start" ? "today-next-action-description" : undefined
            }
            className="btn-primary min-h-12 px-6 py-3 text-body"
            onClick={() => act("start")}
            disabled={busy}
          >
            <Icon name="play" size={18} /> Start focus{" "}
            <kbd className="ms-1 rounded bg-white/15 px-1.5 text-caption">Space</kbd>
          </button>
          <a href="/focus" className="btn-ghost min-h-12 px-4" title="Fullscreen focus mode (F)">
            <Icon name="expand" size={18} />
            <span>Focus mode</span>
          </a>
        </div>
      )}

      {!session && (
        <details className="rounded-2xl border border-line bg-surface-2 px-3 py-2.5">
          <summary className="today-disclosure-summary min-h-8 cursor-pointer font-extrabold">
            <span>Session options · {focusKindLabel(kind)}</span>
            <DisclosureAffordance />
          </summary>
          <div className="mt-3 flex flex-col gap-3">
            <div className="flex flex-wrap gap-2" role="group" aria-label="Session type">
              {FOCUS_KIND_OPTIONS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => setKind(option.id)}
                  aria-pressed={kind === option.id}
                  className={cx(
                    "chip border border-line py-2 text-body-s",
                    kind === option.id
                      ? "bg-on-color text-white"
                      : "bg-surface-1 text-ink hover:bg-surface-2",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <label className="text-body-s font-bold">
              <span className="label">Subject</span>
              <select
                aria-label="Subject"
                value={subjectId}
                onChange={(e) => setSubjectId(e.target.value)}
                className="field"
              >
                <option value="">No subject</option>
                {subjects.map((subject) => (
                  <option key={subject.id} value={subject.id}>
                    {subject.nameEn}
                  </option>
                ))}
              </select>
            </label>
            <button
              className="btn-ghost min-h-11 self-start"
              type="button"
              onClick={() => act("start", { surge: true })}
              disabled={busy}
              title="Surge: ×1.2 focus XP for the first 90 minutes"
            >
              <Icon name="bolt" size={16} /> Start with Surge{" "}
              <kbd className="rounded bg-surface-2 px-1.5 text-caption">S</kbd>
            </button>
          </div>
        </details>
      )}

      <div className="mt-auto flex flex-col gap-2">
        <p className="text-caption font-extrabold uppercase tracking-wider text-muted">Live elapsed time</p>
        <p
          className="font-display text-[72px] leading-none tracking-wide md:text-[96px]"
          aria-live="off"
          aria-label={`Live elapsed time ${formatClock(elapsed)}`}
        >
          {formatClock(elapsed)}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          {session?.surge && (
            <Chip tone="dark" icon="bolt">
              Surge ×1.2
            </Chip>
          )}
          {session && running && (
            <button
              className="btn-primary min-h-12 px-6 py-3 text-body"
              onClick={() => act("pause")}
              disabled={busy}
            >
              <Icon name="pause" size={18} /> Pause
            </button>
          )}
          {session && !running && (
            <button
              id="focus-resume"
              aria-describedby={
                resolvedRecommendation.target === "focus-resume" ? "today-next-action-description" : undefined
              }
              className="btn-primary min-h-12 px-6 py-3 text-body"
              onClick={() => act("resume")}
              disabled={busy}
            >
              <Icon name="play" size={18} /> Resume
            </button>
          )}
          {session && (
            <>
              <button
                className="btn-ghost min-h-12 px-6 py-3 text-body"
                onClick={() => act("stop")}
                disabled={busy}
              >
                <Icon name="stop" size={16} /> Finish
              </button>
              <button
                className="btn-ghost min-h-12 px-4"
                onClick={() => confirm("Discard this session? Nothing will be recorded.") && act("discard")}
                disabled={busy}
                title="Discard session"
              >
                <Icon name="trash" size={18} />
                <span className="sr-only">Discard</span>
              </button>
            </>
          )}
        </div>
        {idleAsk !== null && idleWarning.current?.sessionId === session?.id && session?.status === "running" && (
          <div
            role="alertdialog"
            aria-label="Still there?"
            className="mt-3 flex flex-wrap items-center gap-3 rounded-2xl bg-on-color px-4 py-3 text-white"
          >
            <span className="text-body-s font-bold">
              Still studying? The timer pauses in a minute without an answer.
            </span>
            <button
              className="btn bg-yellow px-4 py-1.5 text-on-color"
              onClick={() => {
                lastActive.current = Date.now();
                setIdleAsk(null);
              }}
            >
              I&apos;m here
            </button>
          </div>
        )}
        {error && (
          <p
            role="alert"
            className="mt-3 rounded-2xl bg-on-color px-4 py-2 text-body-s font-semibold text-white"
          >
            {error}
          </p>
        )}
        {blockCompletion.error && (
          <p
            role="alert"
            aria-live="polite"
            className="mt-3 rounded-2xl bg-on-color px-4 py-2 text-body-s font-semibold text-white"
          >
            Retrying focus sync: {blockCompletion.error}
          </p>
        )}
      </div>

      <TodayGuidance
        recommendation={resolvedRecommendation}
        mascots={mascots}
        onAction={handleRecommendationAction}
        onContinue={() => {
          setCompletion(null);
          void act("start");
        }}
        onDismiss={() => setCompletion(null)}
      />

    </section>
  );
}
