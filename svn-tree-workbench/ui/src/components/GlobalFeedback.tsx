import { createPortal } from "preact/compat";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { activeFeedbackHost, subscribeFeedbackHost } from "../lib/dialog-feedback-host";
import type { WorkbenchNotice } from "../hooks/useNoticeCoordinator";
import { documentTranslator } from "../i18n";
import { Icon } from "./primitives";

export function GlobalFeedback({ notice, onDismiss }: {
  notice: WorkbenchNotice | undefined;
  onDismiss: (id?: number) => void;
}) {
  const t = documentTranslator();
  const [host, setHost] = useState(activeFeedbackHost);
  const [expanded, setExpanded] = useState(false);
  const bar = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const update = () => setHost(activeFeedbackHost());
    const unsubscribe = subscribeFeedbackHost(update);
    update();
    return unsubscribe;
  }, []);
  useLayoutEffect(() => {
    const element = bar.current;
    if (!element) return;
    const root = document.documentElement;
    const measure = () => root.style.setProperty("--global-feedback-height", `${element.getBoundingClientRect().height}px`);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => { observer.disconnect(); root.style.removeProperty("--global-feedback-height"); };
  }, [notice, host, expanded]);
  if (!notice) return null;
  const pending = notice.pendingErrors ?? [];
  const rows = expanded ? [notice, ...pending] : [notice];
  const dismiss = (id?: number) => {
    const focused = document.activeElement;
    onDismiss(id);
    requestAnimationFrame(() => {
      if (focused && !focused.isConnected && host.isConnected) host.focus();
    });
  };
  return createPortal(
    <aside ref={bar} class="global-feedback" data-global-feedback>
      <div class="global-feedback__list">
        {rows.map((item) => (
          <div class={`global-feedback__item global-feedback__item--${item.tone}`} role={item.tone === "error" ? "alert" : "status"} key={item.id}>
            <Icon name={item.tone === "success" ? "check" : item.tone === "error" ? "error" : "info"} />
            <span>{item.message}</span>
            <button onClick={() => dismiss(item.id)} aria-label={t("common.dismissNotification")}><Icon name="close" /></button>
          </div>
        ))}
      </div>
      {pending.length ? <button class="global-feedback__toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{t(expanded ? "feedback.collapseErrors" : "feedback.pendingErrors", { count: pending.length })}</button> : null}
    </aside>, host,
  );
}
