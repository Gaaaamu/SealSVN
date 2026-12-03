import { screen } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AutomationLauncher } from "../src/components/AutomationLauncher";
import type { AutomationProfileList, OperationJobSnapshot } from "../src/types";
import { renderWorkbench } from "./render-workbench";

const profiles: AutomationProfileList = {
  defaultProfileId: "build",
  profiles: [{
    id: "build",
    label: "Build",
    extension: ".cmd",
    createdAt: "2026-07-29T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z",
  }],
};

const runningJob: OperationJobSnapshot = {
  id: "automation-job",
  kind: "automation-script",
  state: "running",
  createdAt: "2026-07-29T00:00:00.000Z",
  cancellable: true,
  progress: {
    phase: "running",
    message: "Running script",
    processedItems: 0,
  },
  recentEvents: [],
};

function launcherProps(overrides: Partial<Parameters<typeof AutomationLauncher>[0]> = {}) {
  return {
    profiles,
    disabled: false,
    busy: false,
    onRun: vi.fn(),
    onOpenOutput: vi.fn(),
    onAdd: vi.fn(),
    onRunProfile: vi.fn(),
    onSetDefault: vi.fn(),
    onEdit: vi.fn(),
    onRemove: vi.fn(),
    ...overrides,
  };
}

describe("AutomationLauncher output handoff", () => {
  it("turns the original Run control into the only clickable output entry after hiding", async () => {
    const user = userEvent.setup();
    const props = launcherProps({ busy: true, feedbackJob: runningJob });
    const rendered = renderWorkbench(() => <AutomationLauncher {...props} />, { api: {}, session: {} });

    const output = screen.getByTestId("automation-primary-action") as HTMLButtonElement;
    expect(output.disabled).toBe(false);
    expect(output.textContent).toBeTruthy();
    expect(output.getAttribute("aria-busy")).toBe("true");
    expect(rendered.container.querySelector(".app-toolbar__automation-run .codicon-loading")).toBeTruthy();

    await user.click(output);

    expect(props.onOpenOutput).toHaveBeenCalledOnce();
    expect(props.onRun).not.toHaveBeenCalled();
  });

  it("keeps pre-job startup busy without exposing a false output entry", () => {
    const props = launcherProps({ busy: true });
    renderWorkbench(() => <AutomationLauncher {...props} />, { api: {}, session: {} });

    const run = screen.getByTestId("automation-primary-action") as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(run.getAttribute("aria-label")).toBeNull();
  });
});
