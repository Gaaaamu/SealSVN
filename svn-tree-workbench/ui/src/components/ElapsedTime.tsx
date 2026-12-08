import { useEffect, useState } from "preact/hooks";
import { documentTranslator } from "../i18n";

/** Whole seconds since `startedAt`, updated once a second. */
export function useElapsedSeconds(startedAt: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

export function formatElapsed(seconds: number): string {
  const t = documentTranslator();
  return seconds < 60
    ? t("common.elapsedSeconds", { seconds })
    : t("common.elapsedMinutes", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
}

/**
 * How long a wait has lasted. A timer is not announced as it ticks; the
 * status it sits beside is.
 */
export function ElapsedTime({ seconds, class: className }: { seconds: number; class?: string }) {
  return <span class={className} role="timer">{formatElapsed(seconds)}</span>;
}
