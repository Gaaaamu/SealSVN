import type { ConflictResolutionChoice } from "../types.js";

export const CONFLICT_RESOLUTION_LABELS = {
  working: "Keep current working content and mark resolved",
  "merge-directories": "Merge incoming and local directories",
  "mine-conflict": "Use my changes for conflicting sections",
  "theirs-conflict": "Use incoming changes for conflicting sections",
  "mine-full": "Replace with my full local version",
  "theirs-full": "Replace with the full incoming version",
} as const satisfies Readonly<Record<ConflictResolutionChoice, string>>;

export function conflictResolutionLabel(choice: ConflictResolutionChoice): string {
  return CONFLICT_RESOLUTION_LABELS[choice];
}
