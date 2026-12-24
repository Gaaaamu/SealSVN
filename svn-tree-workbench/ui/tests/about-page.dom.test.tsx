import { screen } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { version as appVersion } from "../../package.json";
import { AboutPage } from "../src/components/AboutPage";
import { setDocumentLocale } from "../src/i18n";
import type { SvnEnvironment, UpdateStatus } from "../src/types";
import type { AboutInstallProps, AboutUpdateProps } from "../src/components/AboutPage";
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

const UP_TO_DATE: UpdateStatus = { currentVersion: appVersion, latestVersion: appVersion, available: false, unseen: false, checkedAt: "2026-12-04T00:00:00.000Z", failed: false };

function update(overrides: Partial<AboutUpdateProps> = {}): AboutUpdateProps {
  return { status: UP_TO_DATE, checking: false, automatic: true, openFailed: false, onCheck: vi.fn(), onOpenDownload: vi.fn(), onAutomaticChange: vi.fn(), ...overrides };
}

describe("AboutPage updates", () => {
  it("states that the version is current and offers a manual check and the startup switch", async () => {
    const user = userEvent.setup();
    const props = update();
    setDocumentLocale("zh-CN");
    renderWorkbench(() => (
      <AboutPage environment={READY_ENVIRONMENT} refreshing={false} onRefresh={vi.fn()} update={props} onClose={vi.fn()} />
    ), { api: {}, session: {} });

    const section = screen.getByRole("region", { name: "更新" });
    expect(section.textContent).toContain("当前已是最新版本。");
    expect(screen.queryByRole("button", { name: "打开下载页面" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "检查更新" }));
    expect(props.onCheck).toHaveBeenCalledTimes(1);
    const automatic = screen.getByRole("checkbox", { name: "启动时自动检查更新" }) as HTMLInputElement;
    expect(automatic.checked).toBe(true);
    await user.click(automatic);
    expect(props.onAutomaticChange).toHaveBeenCalledWith(false);
  });

  it("names a newer version and opens its download page", async () => {
    const user = userEvent.setup();
    const props = update({ status: { ...UP_TO_DATE, latestVersion: "99.0.0", available: true, unseen: true } });
    setDocumentLocale("en-US");
    renderWorkbench(() => (
      <AboutPage environment={READY_ENVIRONMENT} refreshing={false} onRefresh={vi.fn()} update={props} onClose={vi.fn()} />
    ), { api: {}, session: {} });

    expect(screen.getByRole("region", { name: "Updates" }).textContent).toContain("Version 99.0.0 is available.");
    await user.click(screen.getByRole("button", { name: "Open Download Page" }));
    expect(props.onOpenDownload).toHaveBeenCalledTimes(1);
  });

  it("still offers the download page when the check fails, also in the desktop App", async () => {
    const user = userEvent.setup();
    const install: AboutInstallProps = { state: { phase: "idle" }, onDownload: vi.fn(), onCancel: vi.fn(), onRestart: vi.fn() };
    const props = update({ status: { ...UP_TO_DATE, failed: true }, install });
    setDocumentLocale("zh-CN");
    renderWorkbench(() => (
      <AboutPage environment={READY_ENVIRONMENT} refreshing={false} onRefresh={vi.fn()} update={props} onClose={vi.fn()} />
    ), { api: {}, session: {} });

    expect(screen.getByRole("region", { name: "更新" }).textContent).toContain("暂时无法检查更新，请稍后重试，或打开下载页面查看。");
    expect(screen.queryByRole("button", { name: "下载并安装" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "打开下载页面" }));
    expect(props.onOpenDownload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "检查更新" })).toBeTruthy();
  });

  it("downloads and installs a newer version in the desktop App without the release page", async () => {
    const user = userEvent.setup();
    const available: UpdateStatus = { ...UP_TO_DATE, latestVersion: "99.0.0", available: true, unseen: false };
    const install = { state: { phase: "idle" } as AboutInstallProps["state"], onDownload: vi.fn(), onCancel: vi.fn(), onRestart: vi.fn() };
    setDocumentLocale("zh-CN");
    const page = (state: AboutInstallProps["state"]) => (
      <AboutPage environment={READY_ENVIRONMENT} refreshing={false} onRefresh={vi.fn()} update={update({ status: available, install: { ...install, state } })} onClose={vi.fn()} />
    );
    const rendered = renderWorkbench(() => page({ phase: "idle" }), { api: {}, session: {} });

    expect(screen.queryByRole("button", { name: "打开下载页面" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "下载并安装" }));
    expect(install.onDownload).toHaveBeenCalledTimes(1);

    rendered.rerender(page({ phase: "downloading", received: 42, total: 100 }));
    expect(screen.getByRole("region", { name: "更新" }).textContent).toContain("正在下载 99.0.0… 42%");
    expect((screen.getByRole("button", { name: "检查更新" }) as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "取消下载" }));
    expect(install.onCancel).toHaveBeenCalledTimes(1);

    rendered.rerender(page({ phase: "ready", version: "99.0.0" }));
    expect(screen.getByRole("region", { name: "更新" }).textContent).toContain("99.0.0 已下载，重启后完成更新。");
    await user.click(screen.getByRole("button", { name: "重启并更新" }));
    expect(install.onRestart).toHaveBeenCalledTimes(1);

    rendered.rerender(page({ phase: "failed", code: "verify" }));
    expect(screen.getByRole("alert").textContent).toBe("下载的文件未通过校验，已删除，请重试。");
    expect(screen.getByRole("button", { name: "下载并安装" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开下载页面" })).toBeTruthy();
  });
});

describe("AboutPage SVN environment", () => {
  it("leads with the SealSVN version and keeps a working svn.exe to one quiet line", async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    setDocumentLocale("zh-CN");
    renderWorkbench(() => (
      <AboutPage environment={READY_ENVIRONMENT} refreshing={false} onRefresh={onRefresh} update={update()} onClose={vi.fn()} />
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
      <AboutPage environment={TORTOISE_WITHOUT_CLI} refreshing={false} onRefresh={vi.fn()} update={update()} onClose={vi.fn()} />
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
      <AboutPage environment={READY_ENVIRONMENT} refreshing={false} onRefresh={vi.fn()} update={update()} onClose={onClose} />
    ), { api: {}, session: {} });

    expect(screen.getByRole("dialog", { name: "SealSVN" })).toBeTruthy();
    expect(screen.getByText(`Version ${appVersion}`)).toBeTruthy();
    expect(screen.getByRole("region", { name: "SVN command line is ready" }).textContent).toContain("SVN command line 1.14.5");
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    rendered.rerender(<AboutPage environment={READY_ENVIRONMENT} refreshing={false} onRefresh={vi.fn()} update={update()} onClose={onClose} />);
    await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
