import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api";
import { RecoveryPage } from "../src/components/RecoveryPage";
import { setDocumentLocale } from "../src/i18n";
import type { RecoveryOverview, RecoveryRecordSummary } from "../src/types";

const containers: HTMLElement[] = [];

afterEach(() => {
  for (const container of containers.splice(0)) container.remove();
});

function record(overrides: Partial<RecoveryRecordSummary> = {}): RecoveryRecordSummary {
  return {
    id: "rec_1",
    operationKind: "revert",
    planId: "plan-1",
    createdAt: "2026-09-10T10:00:00.000Z",
    updatedAt: "2026-09-10T10:00:05.000Z",
    state: "recovered",
    reconciled: true,
    scopePath: "C:\\work\\project",
    bytes: 15,
    restorable: true,
    targets: [
      { path: "src/app.ts", state: "captured", byteLength: 15, sha256: "a".repeat(64), captureMode: "content-only", properties: [] },
    ],
    ...overrides,
  };
}

function overview(records: RecoveryRecordSummary[]): RecoveryOverview {
  return {
    directory: "C:\\Users\\me\\AppData\\Local\\SVN Tree Workbench\\recovery",
    usedBytes: records.reduce((total, entry) => total + entry.bytes, 0),
    limitBytes: 512 * 1024 * 1024,
    reclaimableBytes: 0,
    recordCount: records.length,
    protectedCount: records.filter((entry) => !entry.restorable).length,
    records,
  };
}

async function renderPage(
  client: Partial<ApiClient>,
  onRestore = vi.fn(),
): Promise<{ container: HTMLElement; onRestore: ReturnType<typeof vi.fn> }> {
  const container = document.createElement("div");
  document.body.append(container);
  containers.push(container);
  await act(async () => {
    render(
      <RecoveryPage
        api={client as ApiClient}
        onRestore={onRestore}
        onClose={() => undefined}
      />,
      container,
    );
  });
  return { container, onRestore };
}

describe("recovery overview", () => {
  it("shows the real directory and footprint the server measured", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderPage({
      recoveryOverview: async () => overview([record(), record({ id: "rec_2", bytes: 5 })]),
    });

    expect(container.querySelector('[data-testid="recovery-page"]')).not.toBeNull();
    expect(container.textContent).toContain("C:\\Users\\me\\AppData\\Local\\SVN Tree Workbench\\recovery");
    expect(container.textContent).toContain("20 B");
    expect(container.textContent).toContain("512.0 MB");
    expect(container.textContent).toContain("src/app.ts");
  });

  it("offers Restore only for a record the server still considers restorable", async () => {
    setDocumentLocale("en-US");
    const restorable = record();
    const changed = record({ id: "rec_changed", restorable: false });
    const unfinished = record({ id: "rec_failed", restorable: false, state: "failed" });
    const { container, onRestore } = await renderPage({
      recoveryOverview: async () => overview([restorable, changed, unfinished]),
    });

    expect(container.querySelector('[data-testid="recovery-restore-rec_1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="recovery-restore-rec_changed"]')).toBeNull();
    expect(container.querySelector('[data-testid="recovery-note-rec_changed"]')?.textContent)
      .toContain("changed after the operation");
    expect(container.querySelector('[data-testid="recovery-note-rec_failed"]')?.textContent)
      .toContain("never verified");

    await act(async () => {
      (container.querySelector('[data-testid="recovery-restore-rec_1"]') as HTMLButtonElement).click();
    });
    expect(onRestore).toHaveBeenCalledWith(expect.objectContaining({ id: "rec_1" }));
  });

  it("reports an empty store without inventing records", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderPage({ recoveryOverview: async () => overview([]) });

    expect(container.textContent).toContain("No local content has been saved yet.");
    expect(container.querySelectorAll("[data-testid^='recovery-record-']")).toHaveLength(0);
  });

  it("names the failure instead of showing an empty page", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderPage({
      recoveryOverview: async () => { throw new Error("loopback offline"); },
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("loopback offline");
  });

  it("renders the state labels in the active locale", async () => {
    setDocumentLocale("zh-CN");
    const { container } = await renderPage({ recoveryOverview: async () => overview([record()]) });

    expect(container.textContent).toContain("本地备份");
    expect(container.textContent).toContain("可恢复");
    setDocumentLocale("en-US");
  });
});
