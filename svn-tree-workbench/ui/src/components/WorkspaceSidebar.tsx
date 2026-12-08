import { useMemo } from "preact/hooks";
import { useRepositoryLocks } from "../hooks/useRepositoryLocks";
import type { RefreshProgress } from "../hooks/useWorkingCopyRefreshCoordinator";
import type {
  ConflictInventory,
  RepositoryStatusSnapshot,
  StatusSnapshot,
} from "../types";
import {
  allChangeSummaryFiltersSelected,
  summarizeChangeKinds,
  summarizeChanges,
  type ChangeKindFilter,
  type ChangeSummaryTone,
} from "../lib/change-summary";
import { documentTranslator } from "../i18n/index";
import type { MessageKey } from "../i18n/types";
import { ElapsedTime, useElapsedSeconds } from "./ElapsedTime";
import { Icon } from "./primitives";

export type WorkbenchView = "changes" | "incoming" | "conflicts" | "log" | "repository" | "tools";

const summaryLabelKeys: Record<ChangeSummaryTone | ChangeKindFilter, MessageKey> = {
  modified: "sidebar.state.modified",
  added: "sidebar.state.added",
  deleted: "sidebar.state.deleted",
  unversioned: "sidebar.state.unversioned",
  conflicted: "sidebar.state.conflicted",
  locked: "sidebar.state.locked",
  blocked: "sidebar.state.blocked",
  files: "sidebar.state.files",
  directories: "sidebar.state.directories",
};

function NavigationIcon({ name }: { name: string }) {
  return <span class="nav-item__icon"><Icon name={name} /></span>;
}

const compactCountFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 2 });

/** Short form of a count for the narrow rail: 999, 1.1K, 34K. */
export function compactNavigationCount(count: number): string {
  return count < 1000 ? String(count) : compactCountFormat.format(count);
}

/**
 * The step a running Refresh is on and how long it has taken, at the foot of
 * the sidebar so it shows from every view. A refresh that ends within a second
 * shows nothing.
 */
function RefreshActivity({ progress }: { progress: RefreshProgress }) {
  const t = documentTranslator();
  const seconds = useElapsedSeconds(progress.startedAt);
  if (seconds < 1) return null;
  return (
    <div class="sidebar__activity">
      <Icon name="loading" />
      <span class="sidebar__activity-text">
        <span role="status">{t(progress.phase === "local" ? "sidebar.refreshScanning" : "sidebar.refreshCheckingConflicts")}</span>
        <ElapsedTime class="sidebar__activity-time" seconds={seconds} />
      </span>
    </div>
  );
}

/** The narrow rail shows the short form so the badge stays inside it. */
function NavigationCount({ count }: { count: number }) {
  return <span class="nav-item__count" data-compact={compactNavigationCount(count)}>{count}</span>;
}

export function WorkspaceSidebar({
  snapshot,
  statusLoading = false,
  refreshProgress,
  conflictInventory,
  conflictScanning,
  conflictScanFailed,
  repositorySnapshot,
  repositoryChecking,
  repositoryStale,
  view,
  changeFilters,
  changeKindFilters,
  onViewChange,
  onToggleChangeFilter,
  onToggleChangeKindFilter,
  onToggleAllChangeFilters,
}: {
  snapshot?: StatusSnapshot;
  /** A working copy is open but its first status read has not finished. */
  statusLoading?: boolean;
  refreshProgress?: RefreshProgress;
  conflictInventory?: ConflictInventory;
  conflictScanning: boolean;
  conflictScanFailed: boolean;
  repositorySnapshot?: RepositoryStatusSnapshot;
  repositoryChecking: boolean;
  repositoryStale: boolean;
  view: WorkbenchView;
  changeFilters: ReadonlySet<ChangeSummaryTone>;
  changeKindFilters: ReadonlySet<ChangeKindFilter>;
  onViewChange: (view: WorkbenchView) => void;
  onToggleChangeFilter: (filter: ChangeSummaryTone) => void;
  onToggleChangeKindFilter: (filter: ChangeKindFilter) => void;
  onToggleAllChangeFilters: () => void;
}) {
  const t = documentTranslator();
  const repositoryLocks = useRepositoryLocks(snapshot?.info, {
    snapshot: repositorySnapshot, stale: repositoryStale,
    checkState: { state: repositoryChecking ? "checking" : repositoryStale ? "failed" : "complete" },
  });
  const summary = useMemo(() => summarizeChanges(snapshot?.items ?? [], repositoryLocks), [snapshot?.items, repositoryLocks]);
  const kindSummary = useMemo(() => summarizeChangeKinds(snapshot?.items ?? []), [snapshot?.items]);
  const allChangeFiltersSelected = allChangeSummaryFiltersSelected(changeFilters);
  const incomingCount = repositorySnapshot?.groups.reduce(
    (total, group) => total + group.items.filter((item) => item.outOfDate).length,
    0,
  );
  const incomingAriaLabel = repositoryChecking
    ? incomingCount === undefined
      ? t("sidebar.incomingAria.checking")
      : t("sidebar.incomingAria.checkingCached", { count: incomingCount })
    : incomingCount === undefined
      ? t("sidebar.incomingAria.notChecked")
      : repositoryStale
        ? t("sidebar.incomingAria.stale", { count: incomingCount })
        : t("sidebar.incomingAria.ready", { count: incomingCount });
  const conflictCount = conflictInventory?.conflicts.length ?? 0;
  const conflictScanIncomplete = conflictScanFailed || conflictInventory?.state === "partial";
  const conflictAriaLabel = conflictScanning
    ? t("sidebar.conflictAria.scanning", { count: conflictCount })
    : conflictScanIncomplete
      ? t("sidebar.conflictAria.incomplete", { count: conflictCount })
      : t("sidebar.conflictAria.ready", { count: conflictCount });

  return (
    <aside class="sidebar">
      <div class="sidebar__body">
        {/*
          navigation is grouped by the task the user is doing, not by
          where the data comes from. The first group is the daily loop —
          local changes, what is waiting to arrive, unresolved conflicts, and
          history. The second is repository-level work: browsing paths and the
          low-frequency tools. Nothing moved out of reach; the frequently used
          four simply come first and the identity of the working copy stays in
          the one scope control at the top.
        */}
        <section class="sidebar__section">
          <h2>{t("sidebar.workspace")}</h2>
          {snapshot || statusLoading ? (
            <>
              <nav aria-label={t("sidebar.views")}>
                <button class={view === "changes" ? "nav-item nav-item--active" : "nav-item"} aria-label={snapshot ? t("sidebar.localChangesAria", { count: snapshot.items.length }) : t("sidebar.localChanges")} aria-busy={snapshot && refreshProgress?.phase !== "local" ? undefined : true} aria-current={view === "changes" ? "page" : undefined} onClick={() => onViewChange("changes")}>
                  <NavigationIcon name={snapshot && refreshProgress?.phase !== "local" ? "files" : "loading"} /><span class="nav-item__label">{t("sidebar.localChanges")}</span>{snapshot ? <NavigationCount count={snapshot.items.length} /> : null}
                </button>
                <button
                  class={`${view === "incoming" ? "nav-item nav-item--active" : "nav-item"}${repositoryChecking ? " nav-item--checking" : ""}`}
                  aria-label={incomingAriaLabel}
                  aria-busy={repositoryChecking}
                  aria-current={view === "incoming" ? "page" : undefined}
                  onClick={() => onViewChange("incoming")}
                >
                  <NavigationIcon name={repositoryChecking ? "loading" : "cloud-download"} />
                  <span class="nav-item__label">{t("sidebar.incomingChanges")}</span>
                  {repositoryChecking ? null : repositoryStale ? <span class="nav-item__state nav-item__state--stale">{t("sidebar.stale")}</span> : incomingCount !== undefined ? <NavigationCount count={incomingCount} /> : null}
                </button>
                <button
                  class={`${view === "conflicts" ? "nav-item nav-item--active" : "nav-item"}${conflictScanning ? " nav-item--conflict-scanning" : conflictScanIncomplete ? " nav-item--conflict-partial" : conflictCount ? " nav-item--conflicted" : ""}`}
                  aria-label={conflictAriaLabel}
                  aria-busy={conflictScanning}
                  aria-current={view === "conflicts" ? "page" : undefined}
                  onClick={() => onViewChange("conflicts")}
                >
                  <NavigationIcon name={conflictScanning ? "loading" : "warning"} />
                  <span class="nav-item__label">{t("sidebar.conflictEditor")}</span>
                  {conflictInventory || conflictCount ? <NavigationCount count={conflictCount} /> : null}
                </button>
                <button class={view === "log" ? "nav-item nav-item--active" : "nav-item"} aria-label={t("sidebar.revisionLog")} aria-current={view === "log" ? "page" : undefined} onClick={() => onViewChange("log")}>
                  <NavigationIcon name="history" /><span class="nav-item__label">{t("sidebar.revisionLog")}</span>
                </button>
              </nav>
              <h3 class="sidebar__subsection">{t("sidebar.repositorySection")}</h3>
              <nav aria-label={t("sidebar.repositorySection")}>
                <button class={view === "repository" ? "nav-item nav-item--active" : "nav-item"} aria-label={t("sidebar.repositoryBrowser")} aria-current={view === "repository" ? "page" : undefined} onClick={() => onViewChange("repository")}>
                  <NavigationIcon name="repo" /><span class="nav-item__label">{t("sidebar.repositoryBrowser")}</span>
                </button>
                <button class={view === "tools" ? "nav-item nav-item--active" : "nav-item"} aria-label={t("sidebar.repositoryTools")} aria-current={view === "tools" ? "page" : undefined} onClick={() => onViewChange("tools")}>
                  <NavigationIcon name="repository-tools" /><span class="nav-item__label">{t("sidebar.repositoryTools")}</span>
                </button>
              </nav>
            </>
          ) : (
            <nav aria-label={t("sidebar.checkoutLauncher")}>
              <button class="nav-item nav-item--active" aria-label={t("sidebar.checkout")} aria-current="page"><NavigationIcon name="checkout" /><span class="nav-item__label">{t("sidebar.checkout")}</span></button>
            </nav>
          )}
        </section>

        {snapshot ? (
          <section class="sidebar__section sidebar__section--summary">
            <div class="sidebar__section-header">
              <h2>{t("sidebar.changeSummary")}</h2>
              <button
                class="sidebar__filter-clear"
                type="button"
                onClick={onToggleAllChangeFilters}
                aria-label={allChangeFiltersSelected ? t("sidebar.hideAllStates") : t("sidebar.showAllStates")}
              >
                {allChangeFiltersSelected ? t("sidebar.none") : t("sidebar.all")}
              </button>
            </div>
            <div class="status-summary" role="group" aria-label={t("sidebar.filterByChangeType")}>
              {summary.map((item) => {
                const label = t(summaryLabelKeys[item.id]);
                return (
                <button
                  class={`status-summary__item${item.count === 0 ? " status-summary__item--empty" : ""}`}
                  type="button"
                  key={item.id}
                  aria-pressed={changeFilters.has(item.id)}
                  aria-label={t("sidebar.changeCount", { label, count: item.count })}
                  title={t("sidebar.changeCount", { label, count: item.count })}
                  onClick={() => onToggleChangeFilter(item.id)}
                >
                  <span class={`status-summary__icon status-summary__icon--${item.id}`}><Icon name={item.icon} /></span>
                  <span class="status-summary__label">{label}</span>
                  <strong>{item.count}</strong>
                </button>
              );
              })}
            </div>
            <div class="kind-filter" role="group" aria-label={t("sidebar.filterByObjectType")}>
              {kindSummary.map((item) => {
                const label = t(summaryLabelKeys[item.id]);
                return (
                <button
                  class={`kind-filter__item${item.count === 0 ? " kind-filter__item--empty" : ""}`}
                  type="button"
                  key={item.id}
                  aria-pressed={changeKindFilters.has(item.id)}
                  aria-label={t("sidebar.changeCount", { label, count: item.count })}
                  title={t("sidebar.changeCount", { label, count: item.count })}
                  onClick={() => onToggleChangeKindFilter(item.id)}
                >
                  <span class="kind-filter__icon" aria-hidden="true"><Icon name={item.icon} /></span>
                  <span class="kind-filter__label">{label}</span>
                  <strong>{item.count}</strong>
                </button>
              );
              })}
            </div>
          </section>
        ) : null}

      </div>
      {refreshProgress && snapshot ? <RefreshActivity progress={refreshProgress} /> : null}
    </aside>
  );
}
