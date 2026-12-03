import { screen } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliHelpPage } from "../src/components/CliHelpPage";
import { setDocumentLocale } from "../src/i18n";
import { cliGuideText } from "../../shared/cli-guide.js";
import { renderWorkbench } from "./render-workbench";

afterEach(() => setDocumentLocale("zh-CN"));
describe("built-in CLI guide", () => {
  it("copies the complete localized guide and closes with Escape", async () => {
    const user = userEvent.setup();
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const onClose = vi.fn();
    setDocumentLocale("zh-CN");
    renderWorkbench(() => <CliHelpPage onClose={onClose} />, { api: {}, session: {} });
    expect(screen.getByRole("dialog", { name: "CLI 与 Agent" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "复制完整说明" }));
    expect(copy).toHaveBeenCalledWith(cliGuideText("zh-CN"));
    expect(copy.mock.calls[0]![0]).toContain("expectedRevision");
    expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });
  it("keeps all text available when copying fails", async () => {
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("Clipboard denied"));
    setDocumentLocale("en-US");
    renderWorkbench(() => <CliHelpPage onClose={vi.fn()} />, { api: {}, session: {} });
    await user.click(screen.getByRole("button", { name: "Copy full guide" }));
    expect(screen.getByRole("status").textContent).toContain("Select and copy");
    expect(screen.getByRole("heading", { name: "Connect an MCP host" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });
});
