import { screen, waitFor } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api";
import { WorkingCopySwitcher } from "../src/components/WorkingCopySwitcher";
import type { SessionResponse, WorkingCopyEntry } from "../src/types";
import { renderWorkbench } from "./render-workbench";

const session: SessionResponse = {
  sessionId: "session-ui-dom",
  workingCopyId: "working-copy-ui-dom",
  mode: "working-copy",
  basePath: "C:\\fixture",
  readOnly: false,
  createdAt: "2026-07-28T00:00:00.000Z",
  info: {
    scopePath: "C:\\fixture",
    workingCopyRoot: "C:\\fixture",
    repositoryRoot: "file:///C:/repository",
    repositoryUrl: "file:///C:/repository/trunk",
    repositoryUuid: "fixture-uuid",
    revision: 1,
  },
};

const entry: WorkingCopyEntry = {
  id: "working-copy-ui-dom",
  label: "Fixture",
  scopePath: "C:\\fixture",
  workingCopyRoot: "C:\\fixture",
  repositoryRoot: "file:///C:/repository",
  repositoryUrl: "file:///C:/repository/trunk",
  repositoryUuid: "fixture-uuid",
  pinned: false,
  createdAt: "2026-07-28T00:00:00.000Z",
  lastOpenedAt: "2026-07-28T00:00:00.000Z",
  sessionOpen: true,
};

describe("WorkingCopySwitcher runtime focus", () => {
  it("opens the switcher and loops Tab and Shift+Tab through its dialog", async () => {
    const user = userEvent.setup();
    const api = {
      workingCopies: vi.fn().mockResolvedValue({ activeWorkingCopyId: entry.id, entries: [entry] }),
    } as unknown as ApiClient;
    renderWorkbench(() => <WorkingCopySwitcher
      api={api}
      session={session}
      locale="zh-CN"
      onOpenOperation={vi.fn()}
      onAdoptSession={vi.fn().mockReturnValue(true)}
      onNotice={vi.fn()}
      canSwitch={vi.fn().mockResolvedValue({ dirtyEpoch: 0 })}
    />, { api, session });

    const trigger = screen.getByRole("button", { name: /fixture.*r1/iu });
    await user.click(trigger);
    const dialog = await screen.findByTestId("working-copy-switcher-dialog");
    const close = screen.getByTestId("working-copy-switcher-close");

    await waitFor(() => expect(document.activeElement).toBe(close));
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(screen.getByTestId("working-copy-add-existing"));
    await user.keyboard("{Tab}");
    expect(document.activeElement).toBe(close);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });
});
