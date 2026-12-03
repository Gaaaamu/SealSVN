import { screen, waitFor } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { writeSessionToken } from "../src/api";
import { App } from "../src/App";
import { createTranslator } from "../src/i18n";
import { renderWorkbench } from "./render-workbench";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const SVN_ENVIRONMENT = {
  status: "ready",
  checkedAt: "2026-07-30T00:00:00.000Z",
  svnExecutable: "C:\\Tools\\svn.exe",
  svnVersion: "1.14.5",
  clients: [],
  packageManagers: ["winget"],
};

describe("App bootstrap lifecycle", () => {
  it("does not restart bootstrap requests after the checkout session publishes", async () => {
    const t = createTranslator("zh-CN");
    writeSessionToken("bootstrap-stability-token");
    const requests = new Map<string, number>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const pathname = new URL(typeof input === "string" ? input : input.toString(), window.location.origin).pathname;
      requests.set(pathname, (requests.get(pathname) ?? 0) + 1);
      if (pathname === "/api/session") {
        return json({
          sessionId: "checkout-session",
          mode: "checkout",
          basePath: "C:\\checkout-base",
          readOnly: false,
          createdAt: "2026-07-28T00:00:00.000Z",
        });
      }
      if (pathname === "/api/svn-environment") return json(SVN_ENVIRONMENT);
      if (pathname === "/api/preferences") return json({});
      if (pathname === "/api/credentials") return json({ configured: false });
      if (pathname === "/api/jobs/active") return json([]);
      if (pathname === "/api/working-copies") return json({ entries: [] });
      throw new Error(`Unexpected bootstrap request: ${pathname}`);
    });

    renderWorkbench(() => <App />, { api: {}, session: {}, network: fetchMock });

    await waitFor(() => expect(screen.getByRole("button", { name: t("shell.toolbar.refresh") })).toBeTruthy());
    await new Promise((resolve) => window.setTimeout(resolve, 25));

    expect(screen.getByText("SealSVN")).toBeTruthy();
    expect(document.title).toBe("SealSVN");
    expect(requests.get("/api/session")).toBe(1);
    expect(requests.get("/api/preferences")).toBe(1);
    expect(requests.get("/api/credentials")).toBe(1);
    expect(requests.get("/api/svn-environment")).toBe(1);
    expect(requests.get("/api/jobs/active")).toBe(1);
  });

  it("switches language in place without restarting the session bootstrap", async () => {
    const user = userEvent.setup();
    writeSessionToken("locale-switch-token");
    const requests = new Map<string, number>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const pathname = new URL(typeof input === "string" ? input : input.toString(), window.location.origin).pathname;
      requests.set(pathname, (requests.get(pathname) ?? 0) + 1);
      if (pathname === "/api/session") return json({
        sessionId: "locale-session",
        mode: "checkout",
        basePath: "C:\\checkout-base",
        readOnly: false,
        createdAt: "2026-07-28T00:00:00.000Z",
      });
      if (pathname === "/api/svn-environment") return json(SVN_ENVIRONMENT);
      if (pathname === "/api/preferences" && init?.method === "POST") return json({
        workingCopyDiffVisible: false,
        revisionDiffVisible: false,
        locale: "en-US",
      });
      if (pathname === "/api/preferences") return json({});
      if (pathname === "/api/credentials") return json({ configured: false });
      if (pathname === "/api/jobs/active") return json([]);
      if (pathname === "/api/working-copies") return json({ entries: [] });
      throw new Error(`Unexpected locale-switch request: ${pathname}`);
    });

    renderWorkbench(() => <App />, { api: {}, session: {}, network: fetchMock });
    await screen.findByRole("button", { name: "帮助" });
    await user.click(screen.getByRole("button", { name: "帮助" }));
    await user.click(screen.getByRole("menuitem", { name: "语言：English" }));

    await screen.findByRole("button", { name: "Help" });
    expect(document.documentElement.lang).toBe("en-US");
    expect(requests.get("/api/session")).toBe(1);
    expect(requests.get("/api/svn-environment")).toBe(1);
    expect(requests.get("/api/jobs/active")).toBe(1);
    expect(requests.get("/api/preferences")).toBe(2);
  });
});
