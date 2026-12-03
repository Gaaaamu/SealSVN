import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  UiPreferenceTransactions,
  type UiPreferencePublication,
} from "../../ui/src/lib/ui-preference-transactions.js";
import type { UiPreferences } from "../../ui/src/types.js";

const DEFAULTS: UiPreferences = {
  workingCopyDiffVisible: false,
  revisionDiffVisible: false,
  locale: "zh-CN",
  updateCheckEnabled: true,
};

function published(publication: UiPreferencePublication): UiPreferences {
  expect(publication.publish).toBe(true);
  if (!publication.publish) throw new Error("Expected preferences to be published.");
  return publication.preferences;
}

describe("UI preference transactions", () => {
  it("keeps a newer same-key intent over a stale success", () => {
    const transactions = new UiPreferenceTransactions(DEFAULTS);
    const first = transactions.begin("workingCopyDiffVisible", true);
    const second = transactions.begin("workingCopyDiffVisible", false);

    expect(first).toBeDefined();
    expect(second?.preferences).toEqual(DEFAULTS);
    expect(published(transactions.succeed(first!.ticket, {
      workingCopyDiffVisible: true,
      revisionDiffVisible: false,
      locale: "zh-CN",
      updateCheckEnabled: true,
    }))).toEqual(DEFAULTS);
    expect(published(transactions.succeed(second!.ticket, DEFAULTS))).toEqual(DEFAULTS);
  });

  it("does not roll back or report a stale same-key failure", () => {
    const transactions = new UiPreferenceTransactions(DEFAULTS);
    const first = transactions.begin("workingCopyDiffVisible", true);
    const second = transactions.begin("workingCopyDiffVisible", false);

    expect(transactions.fail(first!.ticket)).toEqual({
      publish: false,
      reportError: false,
    });
    expect(published(transactions.succeed(second!.ticket, DEFAULTS))).toEqual(DEFAULTS);
  });

  it("projects pending cross-key intent over each full canonical response", () => {
    const transactions = new UiPreferenceTransactions(DEFAULTS);
    const workingCopy = transactions.begin("workingCopyDiffVisible", true);
    const revision = transactions.begin("revisionDiffVisible", true);

    expect(published(transactions.succeed(workingCopy!.ticket, {
      workingCopyDiffVisible: true,
      revisionDiffVisible: false,
      locale: "zh-CN",
      updateCheckEnabled: true,
    }))).toEqual({
      workingCopyDiffVisible: true,
      revisionDiffVisible: true,
      locale: "zh-CN",
      updateCheckEnabled: true,
    });
    expect(published(transactions.succeed(revision!.ticket, {
      workingCopyDiffVisible: true,
      revisionDiffVisible: true,
      locale: "zh-CN",
      updateCheckEnabled: true,
    }))).toEqual({
      workingCopyDiffVisible: true,
      revisionDiffVisible: true,
      locale: "zh-CN",
      updateCheckEnabled: true,
    });
  });

  it("rolls back only the latest failed intent to the canonical projection", () => {
    const transactions = new UiPreferenceTransactions(DEFAULTS);
    const workingCopy = transactions.begin("workingCopyDiffVisible", true);
    const revision = transactions.begin("revisionDiffVisible", true);
    const failure = transactions.fail(workingCopy!.ticket);

    expect(failure).toEqual({
      publish: true,
      preferences: {
        workingCopyDiffVisible: false,
        revisionDiffVisible: true,
        locale: "zh-CN",
        updateCheckEnabled: true,
      },
      reportError: true,
    });
    expect(published(transactions.succeed(revision!.ticket, {
      workingCopyDiffVisible: false,
      revisionDiffVisible: true,
      locale: "zh-CN",
      updateCheckEnabled: true,
    }))).toEqual({
      workingCopyDiffVisible: false,
      revisionDiffVisible: true,
      locale: "zh-CN",
      updateCheckEnabled: true,
    });
  });

  it("resets the canonical snapshot and pending overlays during bootstrap", () => {
    const transactions = new UiPreferenceTransactions(DEFAULTS);
    const pending = transactions.begin("workingCopyDiffVisible", true);

    expect(published(transactions.bootstrap({
      workingCopyDiffVisible: false,
      revisionDiffVisible: true,
      locale: "zh-CN",
      updateCheckEnabled: true,
    }))).toEqual({
      workingCopyDiffVisible: false,
      revisionDiffVisible: true,
      locale: "zh-CN",
      updateCheckEnabled: true,
    });
    expect(transactions.fail(pending!.ticket)).toEqual({
      publish: false,
      reportError: false,
    });
  });

  it("suppresses all late publications and errors after disposal", () => {
    const transactions = new UiPreferenceTransactions(DEFAULTS);
    const pending = transactions.begin("workingCopyDiffVisible", true);
    transactions.dispose();

    expect(transactions.begin("revisionDiffVisible", true)).toBeUndefined();
    expect(transactions.succeed(pending!.ticket, {
      workingCopyDiffVisible: true,
      revisionDiffVisible: false,
      locale: "zh-CN",
      updateCheckEnabled: true,
    })).toEqual({ publish: false });
    expect(transactions.fail(pending!.ticket)).toEqual({
      publish: false,
      reportError: false,
    });
    expect(transactions.bootstrap({
      workingCopyDiffVisible: true,
      revisionDiffVisible: true,
      locale: "zh-CN",
      updateCheckEnabled: true,
    })).toEqual({ publish: false });
  });

  it("wires App to the canonical API response, rollback publication, bootstrap, and disposal", async () => {
    const app = await readFile(path.resolve("ui/src/App.tsx"), "utf8");

    expect(app).toContain("normalizeUiPreferences(await api.setPreference(key, value))");
    expect(app).toContain("preferenceTransactions.current.succeed(");
    expect(app).toContain("preferenceTransactions.current.fail(started.ticket)");
    expect(app).toContain("if (failure.publish) setPreferences(failure.preferences)");
    expect(app).toContain("if (failure.reportError)");
    expect(app).toContain("preferenceTransactions.current.bootstrap(");
    expect(app).toContain("preferenceTransactions.current.dispose()");
  });
});
