import { screen, within } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationConfirmDialog, isFormOperationPreview } from "../src/components/OperationDialogs";
import { WorkbenchTaskDialogs } from "../src/components/WorkbenchTaskDialogs";
import { createTranslator } from "../src/i18n";
import { scopeRootLabel } from "../src/i18n/operation-presentation";
import type { OperationPreview } from "../src/types";
import { createOperationPresentation } from "../../shared/operation-presentation.js";
import { renderWorkbench } from "./render-workbench";

function updatePreview(depth: string): OperationPreview {
  const details = [
    { label: "Revision", value: "HEAD" },
    { label: "Depth", value: depth },
  ];
  return {
    previewId: "update-preview",
    kind: "update",
    expiresAt: "2026-11-13T01:00:00.000Z",
    title: "Confirm SVN Update",
    description: "",
    paths: ["."],
    details,
    warnings: [],
    presentation: createOperationPresentation("update", "Confirm SVN Update", "", details, []),
  };
}

afterEach(() => {
  document.documentElement.lang = "zh-CN";
});

describe("Update confirmation wording", () => {
  it("names the depth as the form does and shows the scope instead of '.'", () => {
    document.documentElement.lang = "zh-CN";
    const preview = updatePreview("working");
    if (!isFormOperationPreview(preview)) throw new Error("Expected a confirmable preview.");
    renderWorkbench(() => <OperationConfirmDialog preview={preview} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />, { api: {}, session: {} });

    expect(screen.getByText("遵循工作副本深度")).toBeTruthy();
    expect(screen.queryByText("working")).toBeNull();
    const paths = document.querySelector(".modal__path-list")!;
    expect(paths.textContent).toBe("工作副本根目录");
  });

  it("keeps an unknown depth verbatim", () => {
    const preview = updatePreview("exclude");
    if (!isFormOperationPreview(preview)) throw new Error("Expected a confirmable preview.");
    renderWorkbench(() => <OperationConfirmDialog preview={preview} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />, { api: {}, session: {} });
    expect(screen.getByText("exclude")).toBeTruthy();
  });

  it("labels '.' as the subdirectory scope when the session is not at the root", () => {
    renderWorkbench(() => <WorkbenchTaskDialogs
      draft={{ kind: "update", paths: [] }}
      preview={updatePreview("infinity")}
      busy={false}
      basePath="C:\\wc"
      workingCopyInfo={{ scopePath: "C:\\wc\\sub", workingCopyRoot: "C:\\wc", repositoryRoot: "file:///r", repositoryUrl: "file:///r/trunk/sub", repositoryUuid: "u", revision: 1 }}
      api={{} as never}
      onRevertPreviewChange={vi.fn()}
      onRevertPreviewFailed={vi.fn()}
      onRevertConfirm={vi.fn()}
      onReview={vi.fn()}
      onConfirm={vi.fn()}
      onCancel={vi.fn()}
    />, { api: {}, session: {} });
    expect(document.querySelector(".modal__path-list")?.textContent).toBe("当前范围（sub）");
    expect(within(document.querySelector<HTMLElement>(".operation-confirm")!).getByText("完整递归")).toBeTruthy();
  });

  it("derives the scope label from the working-copy info", () => {
    const t = createTranslator("en-US");
    const base = { workingCopyRoot: "C:\\wc" };
    expect(scopeRootLabel(undefined, t)).toBe("Working copy root");
    expect(scopeRootLabel({ ...base, scopePath: "c:/WC/" }, t)).toBe("Working copy root");
    expect(scopeRootLabel({ ...base, scopePath: "C:\\wc\\a\\b" }, t)).toBe("Current scope (a/b)");
  });
});
