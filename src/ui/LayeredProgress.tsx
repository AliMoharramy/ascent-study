"use client";

import { useState } from "react";
import { cx, Eyebrow, ProgressBar, type Tone } from "./components";

/**
 * Goal-gradient dashboard (#47, F-INS-08): four progress layers (day / week / realm / campaign) switchable in one
 * click, plus countdowns to the exam and the next boss. The nearest goal is shown first (goal-gradient effect).
 */
export type Layer = { key: string; label: string; value: number; caption: string; tone: Tone };
type WeekPoint = { day: string; label: string; minutes: number; isToday: boolean };

export function LayeredProgress({ layers, countdowns, week, className }: { layers: Layer[]; countdowns: { label: string; value: string }[]; week?: WeekPoint[]; className?: string }) {
  const [active, setActive] = useState(0);
  const l = layers[active]!;
  const activeDays = week?.filter((day) => day.minutes > 0).length ?? 0;
  const weekMinutes = week?.reduce((sum, day) => sum + day.minutes, 0) ?? 0;
  const maxDayMinutes = Math.max(1, ...(week?.map((day) => day.minutes) ?? []));
  return (
    <section className={cx("card flex flex-col gap-4", className)} aria-label="Progress layers">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Eyebrow>How far to the summit</Eyebrow>
        <div className="flex gap-1 rounded-pill bg-surface-2 p-1" role="tablist" aria-label="Progress layer">
          {layers.map((x, i) => (
            <button key={x.key} role="tab" aria-selected={i === active} onClick={() => setActive(i)} className={cx("rounded-pill px-3 py-1 text-caption font-extrabold", i === active ? "bg-purple text-white" : "text-muted hover:text-ink")}>
              {x.label}
            </button>
          ))}
        </div>
      </div>
      <div role="tabpanel" aria-label={l.label}>
        <p className="font-display text-display-m leading-none">{Math.round(l.value * 100)}%</p>
        <ProgressBar value={l.value} tone={l.tone} label={`${l.label} progress`} className="mt-2 h-4" />
        <p className="mt-2 text-body-s font-bold text-muted">{l.caption}</p>
        {l.key === "week" && week && (
          <div className="mt-4 rounded-2xl bg-surface-2 p-3" aria-label="Weekly focus distribution">
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-caption font-extrabold uppercase tracking-wider">Focus by day</h3>
              <p className="text-caption font-bold text-muted">{activeDays} active {activeDays === 1 ? "day" : "days"} · {weekMinutes} recorded min</p>
            </div>
            <div className="grid grid-cols-7 gap-2" role="list" aria-label="Focus minutes for each day of this week">
              {week.map((day) => (
                <div key={day.day} role="listitem" aria-label={`${day.label}: ${day.minutes} focus minutes${day.minutes > 0 ? ", active day" : ", no focus recorded"}`} aria-current={day.isToday ? "date" : undefined} className="min-w-0 text-center">
                  <div className="flex h-16 items-end justify-center rounded-lg bg-surface-1 p-1" aria-hidden="true">
                    <div className="w-full max-w-7 rounded-md bg-yellow-ink" style={{ height: `${day.minutes ? Math.max(8, (day.minutes / maxDayMinutes) * 100) : 4}%` }} />
                  </div>
                  <span className="mt-1 block text-[0.65rem] font-extrabold text-muted">{day.label}</span>
                  <span className="block truncate text-[0.65rem] font-bold">{day.minutes}m</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        {layers.map((x, i) => (
          <button key={x.key} onClick={() => setActive(i)} className="flex flex-col gap-1 rounded-2xl bg-surface-2 p-2 text-start" aria-label={`${x.label}: ${Math.round(x.value * 100)}%`}>
            <span className="text-caption font-extrabold uppercase tracking-wider text-muted">{x.label}</span>
            <ProgressBar value={x.value} tone={x.tone} label={`${x.label} progress`} className="h-1.5" />
          </button>
        ))}
      </div>
      {countdowns.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {countdowns.map((c) => (
            <span key={c.label} className="chip bg-on-color/90 text-white">
              {c.label}: {c.value}
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
