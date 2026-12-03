import { describe, expect, it } from "vitest";
import {
  DEFAULT_UI_PREFERENCES,
  normalizeUiPreferences,
} from "../../ui/src/lib/persisted-state.js";
import type { UiPreferences } from "../../ui/src/types.js";

describe("persisted UI state normalization", () => {
  it("uses defaults when persisted state is absent", () => {
    const normalized = normalizeUiPreferences(undefined);

    expect(normalized).toEqual({
      workingCopyDiffVisible: false,
      revisionDiffVisible: false,
      locale: "zh-CN",
      updateCheckEnabled: true,
    });
    expect(normalized).not.toBe(DEFAULT_UI_PREFERENCES);
  });

  it("preserves valid preferences and defaults omitted fields", () => {
    expect(normalizeUiPreferences({
      workingCopyDiffVisible: true,
      revisionDiffVisible: true,
      locale: "en-US",
    })).toEqual({
      workingCopyDiffVisible: true,
      revisionDiffVisible: true,
      locale: "en-US",
      updateCheckEnabled: true,
    });
    expect(normalizeUiPreferences({
      workingCopyDiffVisible: true,
    })).toEqual({
      workingCopyDiffVisible: true,
      revisionDiffVisible: false,
      locale: "zh-CN",
      updateCheckEnabled: true,
    });
  });

  it("rejects runtime string, number, and null values", () => {
    const invalidFields = {
      workingCopyDiffVisible: "true",
      revisionDiffVisible: 1,
      locale: "fr-FR",
    } as unknown as Partial<UiPreferences>;
    const partlyInvalid = {
      workingCopyDiffVisible: true,
      revisionDiffVisible: "yes",
      locale: "fr-FR",
    } as unknown as Partial<UiPreferences>;

    expect(normalizeUiPreferences(invalidFields)).toEqual(DEFAULT_UI_PREFERENCES);
    expect(normalizeUiPreferences(partlyInvalid)).toEqual({
      workingCopyDiffVisible: true,
      revisionDiffVisible: false,
      locale: "zh-CN",
      updateCheckEnabled: true,
    });
    expect(normalizeUiPreferences(null as unknown as undefined)).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it("keeps the shared defaults frozen", () => {
    expect(Object.isFrozen(DEFAULT_UI_PREFERENCES)).toBe(true);
  });
});
