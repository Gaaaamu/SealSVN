import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { OperationPlan, PlannedEffect } from "../../../shared/operation-plan.js";
import { describeApiError, type ApiClient } from "../api";
import type { FileDiff, OperationPreview, OperationRequest } from "../types";
import { documentTranslator } from "../i18n";
import type { MessageKey } from "../i18n/types";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { observeVirtualViewport, type VirtualViewportSnapshot } from "../lib/virtual-viewport";
import { planOffsetWindow } from "../lib/virtual-window";
import { groupRevertPlan, revertExclusions, revertImpliedSubtreeKey, revertPrimaryActionKey, revertTitleKey, type RevertGroupId } from "../lib/revert-presentation";
import { recoveryNote } from "../lib/recovery-presentation";
import { DiffPanel } from "./DiffPanel";
import { Button, Icon, Spinner } from "./primitives";

const GROUP_META: Record<RevertGroupId, { title: MessageKey; icon: string }> = {
  treeConflict: { title: "revert.group.treeConflict", icon: "warning" },
  restoreReplaced: { title: "revert.group.restoreReplaced", icon: "history" },
  undoCopy: { title: "revert.group.undoCopy", icon: "copy" },
  restoreDeleted: { title: "revert.group.restoreDeleted", icon: "diff-removed" },
  undoAdd: { title: "revert.group.undoAdd", icon: "diff-added" },
  clearConflict: { title: "revert.group.clearConflict", icon: "pass-filled" },
  discardProperties: { title: "revert.group.discardProperties", icon: "properties" },
  restoreProperties: { title: "revert.group.restoreProperties", icon: "properties" },
  discardContent: { title: "revert.group.discardContent", icon: "discard" },
};

function localFileKey(effect: PlannedEffect): MessageKey | undefined {
  switch (effect.revert?.localFile) {
    case "kept-unversioned":
      return "revert.localFile.kept";
    case "removed":
      return "revert.localFile.removed";
    default:
      return undefined;
  }
}

// Flattening groups into one windowed list keeps a large selection usable: only
// viewport-adjacent rows mount, and the confirmation footer never scrolls away.
const REVERT_ROW_HEIGHT = 36;
const REVERT_GROUP_HEADER_HEIGHT = 32;
const REVERT_ROW_NOTE_HEIGHT = 18;
const REVERT_OVERSCAN = 8;
const REVERT_VIEWPORT_HEIGHT = 360;

type RevertListItem =
  | { kind: "group"; id: string; group: RevertGroupId; count: number }
  | { kind: "entry"; id: string; group: RevertGroupId; path: string; effect: PlannedEffect };

// Seed heights for the offset model; mounted rows replace them with real
// measurements, so group headers and note-bearing entries never drift the way
// a single fixed row height did.
function revertItemEstimate(item: RevertListItem): number {
  if (item.kind === "group") return REVERT_GROUP_HEADER_HEIGHT;
  let notes = 0;
  if (localFileKey(item.effect)) notes += 1;
  if (item.effect.revert?.moveCounterpart) notes += 1;
  if (item.effect.revert?.obstructedBy) notes += 1;
  if (item.effect.revert?.impliedSubtreeCount) notes += 1;
  return REVERT_ROW_HEIGHT + notes * REVERT_ROW_NOTE_HEIGHT;
}

function flattenRevertGroups(groups: ReturnType<typeof groupRevertPlan>): RevertListItem[] {
  return groups.flatMap((group) => [
    ...(groups.length === 1 && group.id === "discardContent" ? [] : [
      { kind: "group" as const, id: `group:${group.id}`, group: group.id, count: group.entries.length },
    ]),
    ...group.entries.map((entry) => ({
      kind: "entry" as const,
      id: `entry:${group.id}:${entry.path}`,
      group: group.id,
      path: entry.path,
      effect: entry.effect,
    })),
  ]);
}

export interface RevertDialogProps {
  /** Frozen selection captured when the action was invoked. */
  paths: readonly string[];
  api: ApiClient;
  /**
   * when set, this dialog reviews putting saved content back instead
   * of discarding local changes. The two tasks share this surface because both
   * are a per-path consequence review over a server plan; only the request, the
   * groups, and the recovery note differ.
   */
  recoveryId?: string;
  /** The last preview error, shown without closing the task. */
  failure?: { message: string; detail?: string };
  busy: boolean;
  onPreviewChange: (preview: OperationPreview | undefined) => void;
  onPreviewFailed: (request: OperationRequest, failure: { message: string; detail?: string }) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * the single confirmation surface for a revert. It opens straight
 * into the plan for the already-selected paths — no path input, no second
 * review step and no blanket acknowledgement — and states the per-target
 * consequences the server measured, including what the plan leaves alone.
 */
export function RevertDialog({
  paths,
  api,
  recoveryId,
  failure,
  busy,
  onPreviewChange,
  onPreviewFailed,
  onConfirm,
  onCancel,
}: RevertDialogProps) {
  const t = documentTranslator();
  const [preview, setPreview] = useState<OperationPreview>();
  const [previewFailed, setPreviewFailed] = useState(false);
  const [diffPath, setDiffPath] = useState<string>();
  const [diff, setDiff] = useState<FileDiff>();
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string>();
  const restoring = recoveryId !== undefined;
  // The dialog owns its preview so the task opens directly in the confirmation
  // state instead of going through a generic form first.
  const request = useMemo<OperationRequest>(
    () => (recoveryId === undefined
      ? { kind: "revert", paths: [...paths] }
      : { kind: "recovery-restore", recoveryId, paths: [...paths] }),
    [paths, recoveryId],
  );
  const generation = useRef(0);
  const previewAbort = useRef<AbortController>();
  const diffAbort = useRef<AbortController>();
  const diffRequestId = useRef(0);
  const previewRef = useRef(onPreviewChange);
  const failedRef = useRef(onPreviewFailed);
  previewRef.current = onPreviewChange;
  failedRef.current = onPreviewFailed;

  const runPreview = useCallback(async () => {
    generation.current += 1;
    const current = generation.current;
    // A large selection can take a while to fingerprint, so the request is
    // abortable: closing the task, or re-checking while one is in flight,
    // withdraws the request instead of letting it finish unread.
    previewAbort.current?.abort();
    const controller = new AbortController();
    previewAbort.current = controller;
    try {
      const next = await api.previewOperation(request, controller.signal);
      if (generation.current !== current || controller.signal.aborted) return;
      setPreview(next);
      previewRef.current(next);
    } catch (error) {
      if (generation.current !== current || controller.signal.aborted) return;
      setPreview(undefined);
      previewRef.current(undefined);
      setPreviewFailed(true);
      const presented = describeApiError(error, t, t("appFeedback.operationPreviewFailed"));
      failedRef.current(request, presented);
    }
  }, [api, request, t]);

  useEffect(() => {
    if (failure) return;
    void runPreview();
  }, [failure, runPreview]);
  useEffect(() => () => {
    generation.current += 1;
    previewAbort.current?.abort();
    diffRequestId.current += 1;
    diffAbort.current?.abort();
  }, []);

  const dialogReference = useDialogKeyboard(() => {
    if (!busy) onCancel();
  });

  const plan: OperationPlan | undefined = preview?.plan;
  const groups = useMemo(() => groupRevertPlan(plan, preview?.paths ?? []), [plan, preview?.paths]);
  const exclusions = useMemo(
    () => revertExclusions(plan, [...paths, ...(preview?.paths ?? [])]),
    [plan, paths, preview?.paths],
  );
  const revertableCount = preview?.paths.length ?? 0;
  const pathCount = paths.length;

  const listItems = useMemo(() => flattenRevertGroups(groups), [groups]);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(REVERT_VIEWPORT_HEIGHT);
  const listReference = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = listReference.current;
    if (!element) return;
    return observeVirtualViewport(element, (snapshot: VirtualViewportSnapshot) => {
      setScrollTop((current) => (current === snapshot.scrollTop ? current : snapshot.scrollTop));
      setViewportHeight((current) => (current === snapshot.viewportHeight ? current : Math.max(snapshot.viewportHeight, 0)));
    });
  }, [preview]);
  // Row heights differ by item type and note count; mounted rows correct the
  // seeded estimates so windowing and the spacer track real geometry.
  const measuredHeights = useRef(new Map<string, number>());
  const [heightsVersion, setHeightsVersion] = useState(0);
  const itemOffsets = useMemo(() => {
    const offsets = new Array<number>(listItems.length + 1);
    offsets[0] = 0;
    for (let index = 0; index < listItems.length; index += 1) {
      const item = listItems[index]!;
      offsets[index + 1] = offsets[index]! + (measuredHeights.current.get(item.id) ?? revertItemEstimate(item));
    }
    return offsets;
  }, [listItems, heightsVersion]);
  const virtualWindow = planOffsetWindow({
    offsets: itemOffsets,
    scrollTop,
    viewportHeight: viewportHeight === 0 ? REVERT_VIEWPORT_HEIGHT : viewportHeight,
    overscan: REVERT_OVERSCAN,
  });
  const visibleItems = listItems.slice(virtualWindow.start, virtualWindow.end);
  const measureRow = (item: RevertListItem) => (element: HTMLElement | null) => {
    if (!element) return;
    const measured = element.offsetHeight;
    if (measured <= 0) return;
    if (Math.abs(measured - (measuredHeights.current.get(item.id) ?? revertItemEstimate(item))) <= 1) return;
    measuredHeights.current.set(item.id, measured);
    setHeightsVersion((current) => current + 1);
  };

  const closeDiff = () => {
    diffRequestId.current += 1;
    diffAbort.current?.abort();
    setDiffPath(undefined);
    setDiff(undefined);
    setDiffError(undefined);
    setDiffLoading(false);
  };

  const toggleDiff = (path: string) => {
    if (diffPath === path) {
      closeDiff();
      return;
    }
    // Only the latest request may land: a slower earlier response must not
    // replace the panel the user is looking at now.
    diffRequestId.current += 1;
    const requestId = diffRequestId.current;
    diffAbort.current?.abort();
    const controller = new AbortController();
    diffAbort.current = controller;
    setDiffPath(path);
    setDiff(undefined);
    setDiffError(undefined);
    setDiffLoading(true);
    api.diff(path, controller.signal).then(
      (next) => {
        if (controller.signal.aborted || diffRequestId.current !== requestId) return;
        if (next.path === path) {
          setDiff(next);
          setDiffError(undefined);
        } else {
          setDiff(undefined);
          setDiffError(t("changes.diffEmpty"));
        }
        setDiffLoading(false);
      },
      (error: unknown) => {
        if (controller.signal.aborted || diffRequestId.current !== requestId) return;
        setDiffError(describeApiError(error, t, t("changes.diffEmpty")).message);
        setDiffLoading(false);
      },
    );
  };

  useEffect(() => {
    if (diffPath && preview && !preview.paths.includes(diffPath)) closeDiff();
  }, [preview, diffPath]);

  const submitting = busy && !failure;
  const primaryLabel = preview && plan
    ? restoring
      ? t("recovery.edit.submit", { count: pathCount })
      : t(revertPrimaryActionKey(groups, revertableCount) as MessageKey, { count: revertableCount })
    : t(restoring ? "recovery.edit.submit" : "revert.submit.discard", { count: pathCount });

  return (
    <div class="modal-backdrop" role="presentation">
      <section
        ref={dialogReference}
        class="modal revert-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="revert-dialog-title"
        tabIndex={-1}
        data-testid={restoring ? "recovery-restore-dialog" : "revert-dialog"}
      >
        <header class="modal__header">
          <span class={`modal__icon operation-tone--${restoring ? "recovery-restore" : "revert"}`}>
            <Icon name={restoring ? "history" : "discard"} />
          </span>
          <div>
            <h2 id="revert-dialog-title">
              {restoring
                ? t("recovery.edit.title", { count: pathCount })
                : t(revertTitleKey(pathCount) as MessageKey, { count: pathCount })}
            </h2>
          </div>
        </header>

        {failure ? (
          <div class="operation-warnings" role="alert">
            <p><Icon name="warning" />{failure.message}</p>
            {failure.detail ? <p class="operation-warnings__detail">{failure.detail}</p> : null}
          </div>
        ) : null}

        {!failure && !preview && !previewFailed ? (
          <div class="revert-dialog__busy" role="status">
            <Spinner label={t("revert.preparing")} />
          </div>
        ) : null}

        {revertableCount > 0 && revertableCount !== pathCount ? (
          <p class="revert-dialog__scope">
            {t("revert.scope", { selected: pathCount, count: revertableCount })}
          </p>
        ) : null}

        {preview ? (
          <div
            class="revert-dialog__groups"
            ref={listReference}
            data-testid="revert-plan-list"
            onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
            style={{ maxHeight: `${REVERT_VIEWPORT_HEIGHT}px` }}
          >
            <div class="revert-dialog__spacer" style={{ height: `${virtualWindow.totalHeight}px` }}>
              <div style={{ transform: `translateY(${virtualWindow.offsetTop}px)` }}>
                {visibleItems.map((item) => item.kind === "group" ? (
                  <section
                    key={item.id}
                    ref={measureRow(item)}
                    class={`revert-group revert-group--${item.group}`}
                    data-testid={`revert-group-${item.group}`}
                    style={{ minHeight: `${REVERT_GROUP_HEADER_HEIGHT}px` }}
                  >
                    <header class="revert-group__header">
                      <Icon name={GROUP_META[item.group].icon} />
                      <span class="revert-group__title">{t(GROUP_META[item.group].title, { count: item.count })}</span>
                      <span class="revert-group__count">{item.count}</span>
                    </header>
                  </section>
                ) : (
                  <div
                    key={item.id}
                    ref={measureRow(item)}
                    class="revert-row"
                    data-revert-group={item.group}
                    style={{ minHeight: `${REVERT_ROW_HEIGHT}px` }}
                  >
                    <div class="revert-row__path">
                      <span class="revert-row__name" title={item.path}>{item.path}</span>
                      <Button
                        compact
                        class="revert-row__diff"
                        aria-expanded={diffPath === item.path}
                        onClick={() => toggleDiff(item.path)}
                      >
                        {diffPath === item.path ? t("revert.hideDiff") : t("revert.showDiff")}
                      </Button>
                    </div>
                    {localFileKey(item.effect) ? <p class="revert-row__note">{t(localFileKey(item.effect)!)}</p> : null}
                    {item.effect.revert?.moveCounterpart
                      ? <p class="revert-row__note revert-row__note--related">{t("revert.moveCounterpart", { path: item.effect.revert.moveCounterpart })}</p>
                      : null}
                    {item.effect.revert?.obstructedBy
                      ? <p class="revert-row__note revert-row__note--warning">{t("revert.obstructed", { path: item.effect.revert.obstructedBy })}</p>
                      : null}
                    {item.effect.revert?.impliedSubtreeCount
                      ? <p class="revert-row__note">{t(revertImpliedSubtreeKey(item.effect.revert.impliedSubtreeCount) as MessageKey, { count: item.effect.revert.impliedSubtreeCount })}</p>
                      : null}
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : null}

        {exclusions.obstructed.length + exclusions.notVersioned.length + exclusions.unclassified.length > 0 ? (
          <details class="task-details revert-dialog__exclusions">
            <summary>{t("revert.excluded.summary", { count: exclusions.obstructed.length + exclusions.notVersioned.length + exclusions.unclassified.length })}</summary>
            {(["obstructed", "notVersioned", "unclassified"] as const).map((kind) => exclusions[kind].length ? (
              <section key={kind}><strong>{t(`revert.excluded.${kind}Reason`)}</strong><ul>{exclusions[kind].map((path) => <li key={path}>{path}</li>)}</ul></section>
            ) : null)}
          </details>
        ) : null}
        {plan && !restoring ? (() => {
          // Only a recovery limitation needs attention; routine backup is silent.
          const note = recoveryNote(plan);
          if (!note || note.tone !== "warning") return null;
          const key = note.key;
          return (
            <p
              class="revert-dialog__recovery"
              data-testid="revert-recovery"
              data-recovery-note={key}
            >
              <Icon name="warning" />
              {t(key, note.params)}
            </p>
          );
        })() : null}

        {plan && restoring ? (
          <p class="revert-dialog__recovery revert-dialog__recovery--warning" data-testid="restore-notice">
            <Icon name="warning" />
            {t("recovery.edit.warning")}
          </p>
        ) : null}

        {diffPath ? (
          <div class="revert-dialog__diff">
            <DiffPanel
              path={diffPath}
              diff={diff}
              loading={diffLoading}
              error={diffError}
              emptyMessage={t("changes.diffEmpty")}
              placement="side"
              onClose={closeDiff}
            />
          </div>
        ) : null}

        <footer class="modal__footer">
          <Button data-dialog-initial-focus disabled={busy} onClick={onCancel}>{t("common.cancel")}</Button>
          {failure || previewFailed ? (
            <Button icon="refresh" disabled={busy} onClick={() => { setPreviewFailed(false); void runPreview(); }}>
              {t("revert.retryPreview")}
            </Button>
          ) : null}
          <Button
            tone="danger"
            icon="discard"
            disabled={busy || !preview || revertableCount === 0}
            onClick={onConfirm}
            loading={submitting}
          >
            {submitting ? t("confirmation.running") : primaryLabel}
          </Button>
        </footer>
      </section>
    </div>
  );
}
