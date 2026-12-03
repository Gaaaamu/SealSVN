import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTranslator } from "../../ui/src/i18n/index.js";
import {
  applyResultConflictChoice,
  ConflictMarkerRangeError,
  scanResultConflictMarkers,
} from "../../ui/src/lib/conflict-navigation.js";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

const CONFLICTED = [
  "before",
  "<<<<<<< mine",
  "my line",
  "=======",
  "their line",
  ">>>>>>> incoming",
  "after",
].join("\n");

describe("no user-facing default copy from an internal protocol", () => {
  it("reports why a conflict block could not be applied, in the user's locale", async () => {
    const hunk = scanResultConflictMarkers(CONFLICTED).hunks[0]!;
    const english = createTranslator("en-US");
    const chinese = createTranslator("zh-CN");

    // A range that no longer belongs to this text is its own condition, not a
    // generic "unable to accept" plus an English sentence.
    try {
      applyResultConflictChoice("short", { ...hunk, start: 0, end: 999 }, "mine");
      throw new Error("expected an out-of-range failure");
    } catch (error) {
      expect(error).toBeInstanceOf(ConflictMarkerRangeError);
      expect((error as ConflictMarkerRangeError).reason).toBe("out-of-range");
    }
    expect(english("conflict.error.hunkOutOfRange")).toContain("Reload the conflicted path");
    expect(chinese("conflict.error.hunkOutOfRange")).toContain("重新加载");

    // The markers moved since they were scanned: the range is still inside this
    // text, but the content under it is no longer what was scanned. The
    // replacement is derived from the hunk's own source length, so the failure
    // is stale content rather than an out-of-range range — which is what makes
    // the two conditions distinguishable at all.
    const replacement = hunk.source.replace(/[^\n]/gu, "x");
    const shifted = `${CONFLICTED.slice(0, hunk.start)}${replacement}${CONFLICTED.slice(hunk.end)}`;
    expect(shifted.length).toBe(CONFLICTED.length);
    expect(shifted).not.toBe(CONFLICTED);
    try {
      applyResultConflictChoice(shifted, hunk, "mine");
      throw new Error("expected a stale-marker failure");
    } catch (error) {
      expect((error as ConflictMarkerRangeError).reason).toBe("stale");
    }
    expect(english("conflict.error.staleHunk")).toContain("changed since they were scanned");
    expect(chinese("conflict.error.staleHunk")).toContain("发生了变化");
  });

  it("never surfaces a raw English sentence from the conflict path", async () => {
    const [editor, navigation] = await Promise.all([
      source("ui/src/components/ConflictEditor.tsx"),
      source("ui/src/lib/conflict-navigation.ts"),
    ]);

    // The editor maps the typed reason to a catalog key instead of showing the
    // error's own message, and the navigation module no longer carries user
    // copy at all.
    expect(editor).toContain('t(caught.reason === "stale" ? "conflict.error.staleHunk" : "conflict.error.hunkOutOfRange")');
    expect(editor).toContain('caught instanceof ConflictMarkerRangeError');
    expect(navigation).not.toContain("Conflict marker range is outside");
    expect(navigation).not.toContain("Conflict marker range is stale");
  });

  it("names the clipboard as the reason a copy failed", async () => {
    const [panel, english, chinese] = await Promise.all([
      source("ui/src/components/DiffPanel.tsx"),
      Promise.resolve(createTranslator("en-US")),
      Promise.resolve(createTranslator("zh-CN")),
    ]);

    // "Copy full diff failed" alone leaves the user with nothing to act on; the
    // failure state now names the cause and the way out.
    expect(panel).toContain('t("diff.copyFailedReason")');
    expect(english("diff.copyFailedReason")).toContain("Ctrl+C");
    expect(chinese("diff.copyFailedReason")).toContain("Ctrl+C");
  });

  it("keeps a validation failure of a typed field out of the API-error mapping", async () => {
    const tools = await source("ui/src/components/RepositoryToolsView.tsx");

    expect(tools).toContain("class RevisionInputError extends Error");
    expect(tools).toContain('if (caught instanceof RevisionInputError) return t("repositoryTools.invalidRevision")');
    // The panel error is what the user reads, so it must be a catalog message.
    expect(tools).not.toContain('throw new Error("Revision must be a non-negative safe integer.")');
  });

  it("marks host-contract violations instead of translating unreachable sentences", async () => {
    const [api, storage, diffView] = await Promise.all([
      source("ui/src/api.ts"),
      source("ui/src/lib/storage-keys.ts"),
      source("ui/src/lib/diff-view.ts"),
    ]);

    // Each of these can only fire when the host or the app broke its own
    // contract, so they are marked rather than given copy no user will read.
    expect(api).toContain('throw new Error("A working-copy session token is required."); // internal-invariant');
    expect(storage).toContain('throw new Error("A session storage scope is required."); // internal-invariant');
    expect(storage).toContain('throw new Error("A handoff warning session is required."); // internal-invariant');
    expect(diffView).toContain('throw new Error("Clipboard access is unavailable."); // internal-invariant');
  });
});
