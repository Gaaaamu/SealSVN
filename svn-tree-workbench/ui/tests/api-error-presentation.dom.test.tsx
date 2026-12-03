import { screen } from "@testing-library/preact";
import { describe, expect, it } from "vitest";
import { ApiError, describeApiError } from "../src/api";
import { documentTranslator } from "../src/i18n";
import { renderWorkbench } from "./render-workbench";

function planBlockedError(): ApiError {
  return new ApiError(
    "Commit selection is incomplete:\n- \"del/f1.txt\" is inside the deleted directory \"del\", which is not part of this commit; select \"del\" itself (its deletion commits recursively).",
    422,
    "OPERATION_PLAN_BLOCKED",
    { blocker: "deleted-ancestor-not-selected", path: "del/f1.txt", relatedPath: "del" },
  );
}

describe("describeApiError", () => {
  it("localizes a plan-blocked error by blocker code and keeps the original fallback as detail", () => {
    document.documentElement.lang = "zh-CN";
    const error = planBlockedError();

    const presentation = describeApiError(error, documentTranslator());

    expect(presentation.message).toContain("del/f1.txt");
    expect(presentation.message).toContain("del");
    expect(presentation.message).not.toContain("Commit selection is incomplete");
    // The technical detail keeps the server's original English fallback.
    expect(presentation.detail).toBe(error.message);
  });

  it("renders the localized blocker message with the English detail in the document", () => {
    document.documentElement.lang = "zh-CN";
    renderWorkbench(() => {
      const presentation = describeApiError(planBlockedError(), documentTranslator());
      return <div role="alert">
        <p>{presentation.message}</p>
        {presentation.detail ? <p class="detail">{presentation.detail}</p> : null}
      </div>;
    }, { api: {}, session: {} });

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("del/f1.txt");
    expect(alert.textContent).toContain("Commit selection is incomplete");
    expect(alert.querySelector("p")?.textContent).not.toContain("Commit selection is incomplete");
  });

  it("localizes the preview-conflict and session-busy codes this package can surface", () => {
    document.documentElement.lang = "zh-CN";
    const t = documentTranslator();

    const conflict = describeApiError(
      new ApiError("Commit preview expired; review the current status again.", 409, "PREVIEW_CONFLICT"),
      t,
    );
    expect(conflict.message).not.toContain("expired");
    expect(conflict.detail).toBe("Commit preview expired; review the current status again.");

    const busy = describeApiError(
      new ApiError("Another SVN write job is already active for this session.", 409, "SESSION_BUSY"),
      t,
    );
    expect(busy.message).not.toContain("already active");
    expect(busy.detail).toBe("Another SVN write job is already active for this session.");
  });

  it("localizes against the English catalog when the document is en-US", () => {
    document.documentElement.lang = "en-US";
    const presentation = describeApiError(planBlockedError(), documentTranslator());

    expect(presentation.message).toContain('"del/f1.txt"');
    expect(presentation.message).toContain('"del"');
    expect(presentation.message).toContain("deleted directory");
    expect(presentation.detail).toBe(planBlockedError().message);
  });

  it("falls back to the server text when the code has no catalog mapping", () => {
    document.documentElement.lang = "zh-CN";
    const unmapped = new ApiError("Job is gone.", 404, "JOB_NOT_FOUND");

    expect(describeApiError(unmapped, documentTranslator())).toEqual({ message: "Job is gone." });
  });

  it("passes through plain errors unchanged", () => {
    document.documentElement.lang = "zh-CN";

    expect(describeApiError(new Error("plain failure"), documentTranslator()))
      .toEqual({ message: "plain failure" });
    expect(describeApiError("oops", documentTranslator(), "fallback text"))
      .toEqual({ message: "fallback text" });
  });
});
