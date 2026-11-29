"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FocusCompletionReceipt, FocusView } from "@/server/focus";
import { formatClock } from "@/domain/timer";
import { FOCUS_KIND_OPTIONS, focusKindLabel, type FocusKind } from "@/domain/focus";
import { focusCompletionRecommendation, type TodayRecommendation } from "@/domain/nextBestAction";
import { apiFetch, requestId } from "@/ui/client";
import { ProgressBar } from "@/ui/components";
import { Icon } from "@/ui/icons";
import { useFocusBlockCompletion, type FocusBlockResult } from "@/ui/useFocusBlockCompletion";
import { stageFocusCompletion } from "@/ui/focusCompletionTransfer";
import { isInteractiveShortcutTarget } from "@/ui/keyboard";
import { TodayGuidance } from "../(app)/today/TodayGuidance";

const QUOTES = [
  "One step. Then the next.",
  "The fog only moves when you do.",
  "Seed counts. Start.",
  "Depth beats breadth today.",
];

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

export function FocusMode({
  initial,
  today,
  coreId,
  coreTitle,
  chapterId,
  target,
  doneToday,
}: {
  initial: FocusView | null;
  today: string;
  coreId: string | null;
  coreTitle: string;
  chapterId: string | null;
  target: number;
  doneToday: number;
}) {
  const router = useRouter();
  const [s, setS] = useState(initial);
  const [kind, setKind] = useState<FocusKind>(initial?.kind ?? "video");
  const [minutesToday, setMinutesToday] = useState(doneToday);
  const [now, setNow] = useState(Date.now());
  const [completion, setCompletion] = useState<FocusCompletionReceipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const completedSessionIds = useRef(new Set<string>());
  const currentSessionRef = useRef(initial);
  const observedGameDay = useRef(today);
  const focusActionRevision = useRef(0);
  const syncInFlight = useRef(false);
  const actionInFlight = useRef(false);
  const [idleAsk, setIdleAsk] = useState<number | null>(null);
  const lastActive = useRef(Date.now());
  const idleWarning = useRef<{ sessionId: string; revision: number } | null>(null);
  const anchor = useRef(initial ? { c: Date.now(), e: initial.elapsedMs } : null);
  const [quote] = useState(() => QUOTES[Math.floor(Math.random() * QUOTES.length)]!);
  const apply = useCallback((v: FocusView | null) => {
    if (sessionKey(currentSessionRef.current) !== sessionKey(v)) focusActionRevision.current += 1;
    if (currentSessionRef.current?.id !== v?.id) {
      idleWarning.current = null;
      setIdleAsk(null);
      lastActive.current = Date.now();
    }
    currentSessionRef.current = v;
    setS(v);
    if (v) setCompletion(null);
    if (v) setKind(v.kind);
    anchor.current = v ? { c: Date.now(), e: v.elapsedMs } : null;
  }, []);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250);
    document.documentElement.requestFullscreen?.().catch(() => null);
    return () => {
      clearInterval(t);
      if (document.fullscreenElement) document.exitFullscreen().catch(() => null);
    };
  }, []);
  const showCompletion = useCallback(
    (receipt: FocusCompletionReceipt) => {
      const currentSession = currentSessionRef.current;
      if (
        receipt.gameDay !== observedGameDay.current ||
        completedSessionIds.current.has(receipt.sessionId) ||
        (currentSession && currentSession.id !== receipt.sessionId)
      )
        return false;
      completedSessionIds.current.add(receipt.sessionId);
      focusActionRevision.current += 1;
      apply(null);
      setCompletion(receipt);
      return true;
    },
    [apply],
  );

  const syncFocus = useCallback(async () => {
    if (syncInFlight.current) return;
    syncInFlight.current = true;
    const revision = focusActionRevision.current;
    const requestSessionKey = sessionKey(currentSessionRef.current);
    const requestGameDay = observedGameDay.current;
    try {
      const r = await apiFetch<{
        session: FocusView | null;
        todayMinutes: number;
        gameDay?: string;
        serverNow?: string;
      }>(
        "/api/focus",
      ).catch(() => null);
      if (
        !r ||
        revision !== focusActionRevision.current ||
        requestSessionKey !== sessionKey(currentSessionRef.current) ||
        requestGameDay !== observedGameDay.current
      )
        return;
      if (r.gameDay && r.gameDay !== requestGameDay) {
        focusActionRevision.current += 1;
        observedGameDay.current = r.gameDay;
        setCompletion(null);
        router.refresh();
        return;
      }
      if (!snapshotIsCurrentEnough(currentSessionRef.current, r.session, r.serverNow)) return;
      apply(r.session);
      setMinutesToday(r.todayMinutes);
    } finally {
      syncInFlight.current = false;
    }
  }, [apply, router]);
  useEffect(() => {
    void syncFocus();
    const poll = setInterval(() => void syncFocus(), 30_000);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void syncFocus();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [syncFocus]);
  useEffect(() => {
    if (observedGameDay.current !== today) {
      focusActionRevision.current += 1;
      observedGameDay.current = today;
    }
    setCompletion((current) => (current?.gameDay === today ? current : null));
  }, [today]);

  const reconcileCompletion = useCallback(
    async (sessionId: string) => {
      const revision = focusActionRevision.current;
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
      if (
        !r ||
        revision !== focusActionRevision.current ||
        requestSessionKey !== sessionKey(currentSessionRef.current) ||
        requestGameDay !== observedGameDay.current
      )
        return null;
      if (r.gameDay && r.gameDay !== requestGameDay) {
        focusActionRevision.current += 1;
        observedGameDay.current = r.gameDay;
        setCompletion(null);
        router.refresh();
        return null;
      }
      if (!snapshotIsCurrentEnough(currentSessionRef.current, r.session, r.serverNow)) return null;
      if (r.session) {
        apply(r.session);
        return null;
      }
      if (currentSessionRef.current?.id === sessionId) apply(null);
      return r.completion ?? null;
    },
    [apply, router],
  );

  const showBlockSuccess = useCallback(
    (result: FocusBlockResult) => {
      if (typeof result.todayMinutes === "number") setMinutesToday(result.todayMinutes);
      const sessionId = result.completion?.sessionId ?? result.session?.id;
      if (sessionId) {
        void reconcileCompletion(sessionId).then((receipt) => {
          if (receipt) showCompletion(receipt);
          void syncFocus();
        });
      } else void syncFocus();
    },
    [reconcileCompletion, showCompletion, syncFocus],
  );

  async function act(action: "start" | "pause" | "resume" | "stop", extra: Record<string, unknown> = {}) {
    if (actionInFlight.current) return;
    actionInFlight.current = true;
    const sessionId = currentSessionRef.current?.id;
    const revision = ++focusActionRevision.current;
    setBusy(true);
    setError(null);
    try {
      const r = await apiFetch<{
        session: FocusView | null;
        todayMinutes?: number;
        blockCompleted?: boolean;
        taskAutoCompleted?: boolean;
        completion?: FocusCompletionReceipt | null;
      }>("/api/focus", {
        body: {
          action,
          ...(action === "start" ? {} : { expectedSessionId: sessionId }),
          ...extra,
        },
      });
      if (focusActionRevision.current !== revision) return;
      focusActionRevision.current += 1;
      if (typeof r.todayMinutes === "number") setMinutesToday(r.todayMinutes);
      if (r.blockCompleted && r.session) {
        showBlockSuccess({ ...r, blockCompleted: true, taskAutoCompleted: !!r.taskAutoCompleted });
        return;
      }
      if (r.completion && action === "stop") {
        stageFocusCompletion(r.completion);
        router.push("/today");
        return;
      }
      if (action === "stop") {
        router.push("/today");
        return;
      }
      apply(r.session);
    } catch (cause) {
      if (focusActionRevision.current !== revision) return;
      focusActionRevision.current += 1;
      if (sessionId && action === "stop") {
        const receipt = await reconcileCompletion(sessionId);
        if (receipt) {
          stageFocusCompletion(receipt);
          router.push("/today");
          return;
        }
      }
      void syncFocus();
      setError((cause as Error).message || "Could not sync this focus action");
    } finally {
      actionInFlight.current = false;
      setBusy(false);
    }
  }

  const exitToToday = useCallback(() => {
    if (completion) stageFocusCompletion(completion);
    router.push("/today");
  }, [completion, router]);

  const handleRecommendationAction = useCallback(
    (target: TodayRecommendation["target"]) => {
      if (target === "refresh-today") {
        router.refresh();
        return;
      }
      if (
        target === "tests" ||
        target === "quick-actions" ||
        target === "checkin" ||
        target === "nightly-review"
      ) {
        if (completion) stageFocusCompletion(completion);
        const hash =
          target === "tests"
            ? "#tests"
            : target === "quick-actions"
              ? "#today-quick-actions"
              : "#today-close";
        router.push(`/today${hash}`);
      }
    },
    [completion, router],
  );
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector("dialog[open], [role='alertdialog']")) return;
        exitToToday();
        return;
      }
      if (e.code === "Space") {
        if (
          e.repeat ||
          e.ctrlKey ||
          e.metaKey ||
          e.altKey ||
          isInteractiveShortcutTarget(e.target) ||
          document.querySelector("dialog[open], [role='alertdialog']")
        )
          return;
        e.preventDefault();
        if (actionInFlight.current) return;
        if (!s) void act("start", startPayload());
        else void act(s.status === "running" ? "pause" : "resume");
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  });
  useEffect(() => {
    if (s?.status !== "running") {
      idleWarning.current = null;
      setIdleAsk(null);
      lastActive.current = Date.now();
      return;
    }
    const expectedSessionId = s.id;
    const mark = () => {
      if (currentSessionRef.current?.id === expectedSessionId) lastActive.current = Date.now();
    };
    const events = ["mousemove", "keydown", "pointerdown", "scroll", "touchstart"];
    events.forEach((event) => window.addEventListener(event, mark, { passive: true }));
    const timer = setInterval(async () => {
      const currentSession = currentSessionRef.current;
      if (!currentSession || currentSession.id !== expectedSessionId || currentSession.status !== "running") return;
      const idleFor = Date.now() - lastActive.current;
      if (idleAsk === null && idleFor > 5 * 60_000) {
        idleWarning.current = { sessionId: expectedSessionId, revision: focusActionRevision.current };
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
          focusActionRevision.current !== warning.revision
        )
          return;
        const response = await apiFetch<{ session: FocusView | null }>("/api/focus", {
          body: { action: "idle", expectedSessionId: warning.sessionId },
        }).catch(() => null);
        if (
          response &&
          warning.revision === focusActionRevision.current &&
          currentSessionRef.current?.id === warning.sessionId &&
          snapshotIsCurrentEnough(currentSessionRef.current, response.session)
        )
          apply(response.session);
      }
    }, 5000);
    return () => {
      events.forEach((event) => window.removeEventListener(event, mark));
      clearInterval(timer);
    };
  }, [s?.id, s?.status, idleAsk, apply]);
  const elapsed =
    s && anchor.current ? anchor.current.e + (s.status === "running" ? now - anchor.current.c : 0) : 0;
  const syncEndedBlock = useCallback(() => {
    void syncFocus();
  }, [syncFocus]);
  const blockCompletion = useFocusBlockCompletion(s, elapsed, showBlockSuccess, syncEndedBlock);
  const sessionCountsToday = s?.gameDay === today;
  const completedToday = Math.max(
    0,
    minutesToday - (sessionCountsToday ? Math.floor(s!.elapsedMs / 60_000) : 0),
  );
  const mins = completedToday + (sessionCountsToday ? Math.floor(elapsed / 60_000) : 0);
  function startPayload() {
    return {
      kind,
      chapterId,
      subjectId: chapterId?.replace(/-\d+$/, "") ?? null,
      taskSource: coreId ? "Today" : null,
      taskId: coreId,
      taskTitle: coreId ? coreTitle : null,
      clientRequestId: requestId(),
    };
  }
  return (
    <main id="main" className="grid min-h-dvh place-items-center bg-bg p-6">
      <div className="flex w-full max-w-xl flex-col items-center gap-6 text-center">
        <p className="text-body font-extrabold text-muted" dir="auto">
          {coreTitle}
        </p>
        {s?.taskTitle && (
          <p className="text-body font-bold" dir="auto">
            Working on: {s.taskTitle}
          </p>
        )}
        {(error || blockCompletion.error) && (
          <p
            role="alert"
            aria-live="polite"
            className="rounded-2xl bg-on-color px-4 py-3 text-body-s font-bold text-white"
          >
            {error ?? `Retrying focus sync: ${blockCompletion.error}`}
          </p>
        )}
        {s && (
          <div className="flex flex-wrap justify-center gap-2">
            <span className="chip">{focusKindLabel(s.kind)}</span>
            <span className="chip">{s.status === "running" ? "Live" : "Paused"}</span>
          </div>
        )}
        <p
          className="font-display text-[clamp(96px,22vw,200px)] leading-none tracking-wide"
          aria-label={`Elapsed ${formatClock(elapsed)}`}
        >
          {formatClock(elapsed)}
        </p>
        <div className="w-full">
          <ProgressBar value={mins / Math.max(1, target)} tone="yellow" label="Standard goal" />
          <p className="mt-2 text-body-s font-bold text-muted">
            {mins} / {target} min Standard goal {s?.surge && "· Surge ×1.2"}
          </p>
        </div>
        {idleAsk !== null && idleWarning.current?.sessionId === s?.id && s?.status === "running" && (
          <div
            role="alertdialog"
            aria-label="Still there?"
            className="flex flex-wrap items-center justify-center gap-3 rounded-2xl bg-on-color px-4 py-3 text-white"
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
        <div className="flex flex-wrap justify-center gap-3">
          {!s && !completion && (
            <div className="flex flex-wrap justify-center gap-2" role="group" aria-label="Session type">
              {FOCUS_KIND_OPTIONS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => setKind(option.id)}
                  aria-pressed={kind === option.id}
                  className={`chip border-2 border-on-color/80 py-1.5 text-body-s ${kind === option.id ? "bg-on-color text-white" : "bg-transparent text-on-color hover:bg-on-color/10"}`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          )}
          {!s && !completion && (
            <button
              className="btn-primary px-8 py-4 text-body"
              onClick={() => act("start", startPayload())}
              autoFocus
            >
              <Icon name="play" size={18} /> Start
            </button>
          )}
          {s && (
            <button
              className="btn-primary px-8 py-4 text-body"
              onClick={() => act(s.status === "running" ? "pause" : "resume")}
              disabled={busy}
            >
              <Icon name={s.status === "running" ? "pause" : "play"} size={18} />{" "}
              {s.status === "running" ? "Pause" : "Resume"}
            </button>
          )}
          {s && (
            <button className="btn-ghost px-8 py-4 text-body" onClick={() => act("stop")} disabled={busy}>
              <Icon name="stop" size={16} /> Finish
            </button>
          )}
        </div>
        {completion && (
          <div className="w-full text-start">
            <TodayGuidance
              recommendation={focusCompletionRecommendation({
                sessionId: completion.sessionId,
                kind: completion.kind,
                gameDay: completion.gameDay,
                minutes: completion.minutes,
                taskAutoCompleted: completion.taskAutoCompleted,
              })}
              onAction={handleRecommendationAction}
              onContinue={() => {
                setCompletion(null);
                void act("start", startPayload());
              }}
              onDismiss={() => setCompletion(null)}
              alternativesHref="/today#today-quick-actions"
            />
          </div>
        )}
        <p className="text-body-s italic text-muted">{quote}</p>
        <button className="text-caption text-muted underline" onClick={exitToToday}>
          Exit focus mode (Esc)
        </button>
      </div>
    </main>
  );
}
