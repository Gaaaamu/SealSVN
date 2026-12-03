import type { ConflictResolutionChoice } from "../../server/src/types.js";

type HypotheticalExtendedChoice = ConflictResolutionChoice | "future-choice";

const incompleteChoiceTable = {
  working: true,
  "merge-directories": true,
  "mine-conflict": true,
  "theirs-conflict": true,
  "mine-full": true,
  "theirs-full": true,
  // @ts-expect-error A new union member must force its canonical table to be updated.
} satisfies Readonly<Record<HypotheticalExtendedChoice, true>>;

void incompleteChoiceTable;
