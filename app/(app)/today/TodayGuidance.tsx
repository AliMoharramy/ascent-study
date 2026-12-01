"use client";

import Link from "next/link";
import type { TodayRecommendation } from "@/domain/nextBestAction";
import { MascotSlot } from "@/ui/Mascot";
import { Eyebrow } from "@/ui/components";
import { Icon } from "@/ui/icons";

const TARGET_LINKS: Partial<Record<TodayRecommendation["target"], { href: string; label: string }>> = {
  "mini-run": { href: "/run", label: "Open Mini-run" },
  "study-log": { href: "/study-log", label: "Open Study Log" },
  "forge-review": { href: "/forge?tab=review", label: "Open review queue" },
  "forge-errors": { href: "/forge?tab=errors", label: "Open error analysis" },
  "final-kit": { href: "/final", label: "Open Final Ascent kit" },
  "daily-agenda": { href: "#today-agenda-title", label: "View today’s agenda" },
};

export function TodayGuidance({
  recommendation,
  mascots = true,
  showAlternatives = true,
  onAction,
  onContinue,
  onDismiss,
  alternativesHref = "#today-quick-actions",
  beforeNavigate,
}: {
  recommendation: TodayRecommendation;
  mascots?: boolean;
  showAlternatives?: boolean;
  onAction: (target: TodayRecommendation["target"]) => void;
  onContinue?: () => void;
  onDismiss?: () => void;
  alternativesHref?: string;
  beforeNavigate?: () => void;
}) {
  const completed = recommendation.reasonCode === "confirmed-focus-completion";
  const mascotState =
    recommendation.reasonCode === "comeback-quest" ? "warning" : completed ? "cheering" : "thinking";
  const link = TARGET_LINKS[recommendation.target];
  const actionLabel =
    recommendation.target === "tests"
      ? "Log tests"
      : recommendation.target === "checkin"
        ? "Open check-in"
        : recommendation.target === "nightly-review"
          ? "Open nightly review"
          : recommendation.target === "quick-actions"
            ? "Choose another activity"
            : null;

  return (
    <section
      className="mt-2 rounded-2xl border border-line bg-mint/15 p-3"
      aria-label="Archie recommendation"
      data-action-id={recommendation.actionId}
      data-reason-code={recommendation.reasonCode}
    >
      <div className="flex items-start gap-2.5">
        <MascotSlot character="archie" state={mascotState} size="xs" enabled={mascots} />
        <div className="min-w-0 flex-1">
          <Eyebrow>Archie · suggested next step</Eyebrow>
          <h3 className="mt-1 text-body-s font-extrabold">{recommendation.title}</h3>
          <p
            id="today-next-action-description"
            className="mt-1 break-words text-caption text-muted"
            dir="auto"
          >
            {recommendation.description}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
            {link && (
              <Link href={link.href} onClick={beforeNavigate} className="btn-ghost min-h-9 px-3 text-caption">
                {link.label}
                <Icon name="arrow" size={13} />
              </Link>
            )}
            {actionLabel && (
              <button
                type="button"
                className="btn-ghost min-h-9 px-3 text-caption"
                onClick={() => onAction(recommendation.target)}
              >
                {actionLabel}
                <Icon name="arrow" size={13} />
              </button>
            )}
            {recommendation.target === "refresh-today" && (
              <button
                type="button"
                className="btn-ghost min-h-9 px-3 text-caption"
                onClick={() => onAction("refresh-today")}
              >
                Refresh today
                <Icon name="arrow" size={13} />
              </button>
            )}
            {completed && onContinue && (
              <button type="button" className="btn-ghost min-h-9 px-3 text-caption" onClick={onContinue}>
                Continue studying
              </button>
            )}
            {completed && onDismiss && (
              <button
                type="button"
                className="min-h-9 px-2 text-caption font-bold text-muted underline"
                onClick={onDismiss}
              >
                Dismiss
              </button>
            )}
            {showAlternatives && (
              <Link
                href={alternativesHref}
                onClick={beforeNavigate}
                className="min-h-9 py-2 text-caption font-bold text-purple-ink underline"
              >
                Choose another activity
              </Link>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
