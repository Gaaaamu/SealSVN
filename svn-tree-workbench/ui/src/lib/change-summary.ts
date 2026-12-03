import type { StatusItem } from "../types.js";
import type { RepositoryLockHint } from "./repository-locks.js";

export type ChangeSummaryTone = "modified" | "added" | "deleted" | "unversioned" | "conflicted" | "locked" | "blocked";
export type ChangeKindFilter = "files" | "directories";

export const CHANGE_SUMMARY_FILTERS = [
  "modified",
  "added",
  "deleted",
  "unversioned",
  "conflicted",
  "locked",
  "blocked",
] as const satisfies readonly ChangeSummaryTone[];

export const DEFAULT_CHANGE_SUMMARY_FILTERS: readonly ChangeSummaryTone[] = CHANGE_SUMMARY_FILTERS;

export const DEFAULT_CHANGE_KIND_FILTERS: readonly ChangeKindFilter[] = ["files", "directories"];

export interface ChangeSummaryItem {
  id: ChangeSummaryTone;
  icon: string;
  count: number;
}

export interface ChangeKindSummaryItem {
  id: ChangeKindFilter;
  icon: string;
  count: number;
}

function matchesModified(item: StatusItem): boolean {
  return ["modified", "replaced"].includes(item.itemStatus)
    || (["normal", "none"].includes(item.itemStatus) && item.propertyStatus === "modified");
}

function matchesAdded(item: StatusItem): boolean {
  return item.itemStatus === "added";
}

function matchesDeleted(item: StatusItem): boolean {
  return item.itemStatus === "deleted" || item.itemStatus === "missing";
}

function matchesUnversioned(item: StatusItem): boolean {
  return item.itemStatus === "unversioned";
}

function matchesConflicted(item: StatusItem): boolean {
  return item.itemStatus === "conflicted" || item.propertyStatus === "conflicted" || item.treeConflicted;
}

function matchesBlocked(item: StatusItem): boolean {
  if (["normal", "none", "ignored", "external"].includes(item.itemStatus)) return false;
  return !matchesModified(item)
    && !matchesAdded(item)
    && !matchesDeleted(item)
    && !matchesUnversioned(item)
    && !matchesConflicted(item);
}

const DEFINITIONS: Array<Omit<ChangeSummaryItem, "count"> & { matches: (item: StatusItem) => boolean }> = [
  {
    id: "modified",
    icon: "edit",
    matches: matchesModified,
  },
  { id: "added", icon: "diff-added", matches: matchesAdded },
  {
    id: "deleted",
    icon: "diff-removed",
    matches: matchesDeleted,
  },
  { id: "unversioned", icon: "question", matches: matchesUnversioned },
  {
    id: "conflicted",
    icon: "warning",
    matches: matchesConflicted,
  },
  { id: "locked", icon: "lock", matches: (item) => Boolean(item.lock) },
  { id: "blocked", icon: "warning", matches: matchesBlocked },
];

const KIND_DEFINITIONS: Array<Omit<ChangeKindSummaryItem, "count"> & { matches: (item: StatusItem) => boolean }> = [
  { id: "files", icon: "file", matches: (item) => !item.isDirectory },
  { id: "directories", icon: "folder", matches: (item) => item.isDirectory },
];

function matchesSummary(item: StatusItem, definition: (typeof DEFINITIONS)[number], locks?: ReadonlyMap<string, RepositoryLockHint>): boolean {
  return definition.id === "locked" && locks?.has(item.path)
    ? Boolean(locks.get(item.path)?.lock) : definition.matches(item);
}

export function summarizeChanges(items: readonly StatusItem[], locks?: ReadonlyMap<string, RepositoryLockHint>): ChangeSummaryItem[] {
  return DEFINITIONS.map(({ matches, ...definition }) => ({
    ...definition,
    count: items.reduce((total, item) => total + Number(matchesSummary(item, { matches, ...definition }, locks)), 0),
  }));
}

export function allChangeSummaryFiltersSelected(filters: ReadonlySet<ChangeSummaryTone>): boolean {
  return filters.size === CHANGE_SUMMARY_FILTERS.length
    && CHANGE_SUMMARY_FILTERS.every((filter) => filters.has(filter));
}

export function matchesChangeSummaryFilter(item: StatusItem, filters: ReadonlySet<ChangeSummaryTone>, locks?: ReadonlyMap<string, RepositoryLockHint>): boolean {
  if (filters.size === 0) return false;
  return DEFINITIONS.some((definition) => filters.has(definition.id) && matchesSummary(item, definition, locks));
}

export function summarizeChangeKinds(items: readonly StatusItem[]): ChangeKindSummaryItem[] {
  return KIND_DEFINITIONS.map(({ matches, ...definition }) => ({
    ...definition,
    count: items.reduce((total, item) => total + Number(matches(item)), 0),
  }));
}

export function matchesChangeKindFilter(item: StatusItem, filters: ReadonlySet<ChangeKindFilter>): boolean {
  return KIND_DEFINITIONS.some((definition) => filters.has(definition.id) && definition.matches(item));
}
