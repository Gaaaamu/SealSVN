import { screen } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationFormDialog } from "../src/components/OperationDialogs";
import { renderWorkbench } from "./render-workbench";

describe("operation form localization", () => {
  it.each([
    { locale: "zh-CN", title: "检出工作副本", repositoryUrl: "仓库 URL", review: "下一步" },
    { locale: "en-US", title: "Checkout Working Copy", repositoryUrl: "Repository URL", review: "Review exact operation" },
  ])("renders the shared checkout dialog in $locale", ({ locale, title, repositoryUrl, review }) => {
    document.documentElement.lang = locale;
    renderWorkbench(() => <OperationFormDialog
      draft={{ kind: "checkout" }}
      basePath="C:\\checkout-base"
      busy={false}
      onCancel={vi.fn()}
      onReview={vi.fn()}
    />, { api: {}, session: {} });

    expect(screen.getByRole("heading", { name: title })).toBeTruthy();
    expect(screen.getByLabelText(repositoryUrl).getAttribute("placeholder")).toBe("https://server/svn/project/trunk");
    expect(screen.getByRole("button", { name: review })).toBeTruthy();
  });
});

afterEach(() => {
  document.documentElement.lang = "zh-CN";
});
