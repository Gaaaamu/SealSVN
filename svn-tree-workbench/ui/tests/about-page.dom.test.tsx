import { screen } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { version as appVersion } from "../../package.json";
import { AboutPage } from "../src/components/AboutPage";
import { setDocumentLocale } from "../src/i18n";
import type { SvnEnvironment } from "../src/types";
import { renderWorkbench } from "./render-workbench";

afterEach(() => setDocumentLocale("zh-CN"));

const READY_ENVIRONMENT: SvnEnvironment = {
  status: "ready",
  checkedAt: "2026-07-30T00:00:00.000Z",
  svnExecutable: "C:\\Program Files\\SlikSvn\\bin\\svn.exe",
  svnVersion: "1.14.5",
  clients: [{ kind: "sliksvn", name: "SlikSVN", installPath: "C:\\Program Files\\SlikSvn", cliAvailable: true }],
  packageManagers: ["winget"],
};

const TORTOISE_WITHOUT_CLI: SvnEnvironment = {
  status: "missing",
  checkedAt: "2026-07-30T00:00:00.000Z",
  clients: [{ kind: "tortoise-svn", name: "TortoiseSVN", installPath: "C:\\Program Files\\TortoiseSVN", cliAvailable: false }],
  packageManagers: ["winget", "scoop"],
};

describe("AboutPage SVN environment", () => {
  it("leads with the SealSVN version and keeps a working svn.exe to one quiet line", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    setDocumentLocale("zh-CN");
    renderWorkbench(() => (
      <AboutPage environment={READY_ENVIRONMENT} refreshing={false} onRefresh={onRefresh} onClose={vi.fn()} />
    ), { api: {}, session: {} });

    expect(screen.getByRole("dialog", { name: "SealSVN" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "SealSVN 海豹标志" })).toBeTruthy();
    expect(screen.getByText(`版本 ${appVersion}`)).toBeTruthy();
    const svnLine = screen.getByRole("region", { name: "SVN 命令行可用" });
    expect(svnLine.textContent).toContain("SVN 命令行 1.14.5");
    expect(svnLine.textContent).toContain("C:\\Program Files\\SlikSvn\\bin\\svn.exe");
    expect(screen.queryByRole("heading", { name: "SVN 命令行可用" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "重新检测" }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("常用入口")).toBeNull();
    expect(screen.queryByText(/技术标识/u)).toBeNull();
  });

  it("recommends the TortoiseSVN CLI only for an existing GUI-only install", () => {
    setDocumentLocale("zh-CN");
    renderWorkbench(() => (
      <AboutPage environment={TORTOISE_WITHOUT_CLI} refreshing={false} onRefresh={vi.fn()} onClose={vi.fn()} />
    ), { api: {}, session: {} });

    expect(screen.getByRole("heading", { name: "未找到 svn.exe" })).toBeTruthy();
    expect(screen.getByText("已发现：TortoiseSVN")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "补装现有 TortoiseSVN 的命令行工具" })).toBeTruthy();
    expect(screen.getByText(/winget install --id TortoiseSVN\.TortoiseSVN/u)).toBeTruthy();
    expect(screen.getByText("scoop install sliksvn")).toBeTruthy();
  });

  it("localizes the environment page and closes with Escape or the visible action", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    setDocumentLocale("en-US");
    const rendered = renderWorkbench(() => (
      <AboutPage environment={READY_ENVIRONMENT} refreshing={false} onRefresh={vi.fn()} onClose={onClose} />
    ), { api: {}, session: {} });

    expect(screen.getByRole("dialog", { name: "SealSVN" })).toBeTruthy();
    expect(screen.getByText(`Version ${appVersion}`)).toBeTruthy();
    expect(screen.getByRole("region", { name: "SVN command line is ready" }).textContent).toContain("SVN command line 1.14.5");
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    rendered.rerender(<AboutPage environment={READY_ENVIRONMENT} refreshing={false} onRefresh={vi.fn()} onClose={onClose} />);
    await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
