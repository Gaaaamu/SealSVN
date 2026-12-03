import type { UiPreferences } from "../types.js";

export const DEFAULT_UI_PREFERENCES: Readonly<UiPreferences> = Object.freeze({
  workingCopyDiffVisible: false,
  revisionDiffVisible: false,
  locale: "zh-CN",
  updateCheckEnabled: true,
});

export function normalizeUiPreferences(value: Partial<UiPreferences> | undefined): UiPreferences {
  return {
    workingCopyDiffVisible: typeof value?.workingCopyDiffVisible === "boolean"
      ? value.workingCopyDiffVisible
      : DEFAULT_UI_PREFERENCES.workingCopyDiffVisible,
    revisionDiffVisible: typeof value?.revisionDiffVisible === "boolean"
      ? value.revisionDiffVisible
      : DEFAULT_UI_PREFERENCES.revisionDiffVisible,
    locale: value?.locale === "zh-CN" || value?.locale === "en-US"
      ? value.locale
      : DEFAULT_UI_PREFERENCES.locale,
    updateCheckEnabled: typeof value?.updateCheckEnabled === "boolean"
      ? value.updateCheckEnabled
      : DEFAULT_UI_PREFERENCES.updateCheckEnabled,
  };
}
