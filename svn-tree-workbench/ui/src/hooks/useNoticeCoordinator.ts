import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { createNoticeTimerController, type NoticeTimerController } from "../lib/notice-timer";

const NOTICE_DISPLAY_DURATION_MS = 5_000;

export interface WorkbenchNotice {
  id?: number;
  message: string;
  tone: "success" | "info" | "error";
  issue?: NoticeIssue;
  pendingErrors?: readonly WorkbenchNotice[];
}

export interface NoticeIssue { reason: string; scope: string }
export type ShowNotice = (message: string, tone?: WorkbenchNotice["tone"], issue?: NoticeIssue) => void;
export type ResolveNotice = (issue: NoticeIssue) => void;
const sameIssue = (left: NoticeIssue | undefined, right: NoticeIssue | undefined) => (
  Boolean(left && right && left.reason === right.reason && left.scope === right.scope)
);

/** Owns the only notification timer so App never creates or clears timers. */
export function useNoticeCoordinator() {
  const [notice, setNotice] = useState<WorkbenchNotice>();
  const active = useRef<WorkbenchNotice>();
  const pendingErrors = useRef<WorkbenchNotice[]>([]);
  const nextId = useRef(0);
  const publish = useCallback(() => setNotice(active.current
    ? { ...active.current, pendingErrors: [...pendingErrors.current] }
    : undefined), []);
  const timer = useRef<NoticeTimerController>();
  if (!timer.current) {
    timer.current = createNoticeTimerController({
      durationMs: NOTICE_DISPLAY_DURATION_MS,
      onExpire: () => { active.current = undefined; setNotice(undefined); },
      schedule: (callback, durationMs) => window.setTimeout(callback, durationMs),
      cancel: (handle) => window.clearTimeout(handle),
    });
  }
  useEffect(() => () => timer.current?.dispose(), []);
  const showNotice: ShowNotice = useCallback((message, tone = "success", issue) => {
    const next: WorkbenchNotice = { id: ++nextId.current, message, tone, issue };
    const matches = (item: WorkbenchNotice) => issue ? sameIssue(item.issue, issue) : !item.issue && item.message === message && item.tone === tone;
    if (active.current && matches(active.current)) {
      // Only explicit resolution can clear an identified error.
      if (active.current.tone === "error" && tone !== "error") return;
      timer.current?.dispose();
      active.current = { ...next, id: active.current.id };
      publish();
      if (tone !== "error") timer.current?.restart();
      return;
    }
    if (active.current?.tone === "error") {
      if (tone === "error") {
        const index = pendingErrors.current.findIndex(matches);
        if (index >= 0) pendingErrors.current[index] = { ...next, id: pendingErrors.current[index]!.id };
        else pendingErrors.current.push(next);
        publish();
      }
      return;
    }
    timer.current?.dispose();
    active.current = next;
    publish();
    if (tone !== "error") timer.current?.restart();
  }, [publish]);
  const dismissNotice = useCallback((id?: number) => {
    if (id !== undefined && active.current?.id !== id) {
      pendingErrors.current = pendingErrors.current.filter((item) => item.id !== id);
      publish();
      return;
    }
    timer.current?.dispose();
    active.current = pendingErrors.current.shift();
    publish();
  }, [publish]);
  const resolveNotice: ResolveNotice = useCallback((issue) => {
    pendingErrors.current = pendingErrors.current.filter((item) => !sameIssue(item.issue, issue));
    if (sameIssue(active.current?.issue, issue)) {
      timer.current?.dispose();
      active.current = pendingErrors.current.shift();
    }
    publish();
  }, [publish]);
  return { notice, showNotice, dismissNotice, resolveNotice };
}
