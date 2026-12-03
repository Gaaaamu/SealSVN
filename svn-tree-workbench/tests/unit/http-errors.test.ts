import { describe, expect, it } from "vitest";
import { WorkbenchHttpError, presentHttpError } from "../../server/src/http-errors.js";
import { SvnCommandError } from "../../server/src/svn-runner.js";

describe("HTTP error presentation", () => {
  it("uses an exhaustive code-to-status mapping independent of fallback text", () => {
    const first = presentHttpError(new WorkbenchHttpError("WRITE_APPROVAL_UNAVAILABLE", "Original fallback", { retryAfter: 1 }));
    const second = presentHttpError(new WorkbenchHttpError("WRITE_APPROVAL_UNAVAILABLE", "Translated or revised fallback", { retryAfter: 1 }));

    expect(first).toMatchObject({ code: "WRITE_APPROVAL_UNAVAILABLE", httpStatus: 503, args: { retryAfter: 1 }, source: "typed" });
    expect(second).toMatchObject({ code: "WRITE_APPROVAL_UNAVAILABLE", httpStatus: 503, args: { retryAfter: 1 }, source: "typed" });
  });

  it("classifies SVN authentication from stable SVN error codes before legacy English fallback", () => {
    const error = new SvnCommandError("opaque diagnostic", 1, "svn: E170001: authentication required");
    expect(presentHttpError(error)).toMatchObject({
      code: "SVN_AUTH_REQUIRED",
      httpStatus: 401,
      source: "svn-code",
      fallback: "opaque diagnostic",
    });
  });

  it("marks remaining message parsing as an explicit compatibility fallback", () => {
    expect(presentHttpError(new Error("Request body is too large."))).toMatchObject({
      code: "REQUEST_TOO_LARGE",
      httpStatus: 413,
      source: "legacy-fallback",
    });
  });

  it("presents operation plan blockers as a typed 422 with the first blocker in args", () => {
    const blocked = new WorkbenchHttpError(
      "OPERATION_PLAN_BLOCKED",
      "Commit selection is incomplete:\n- \"del/f1.txt\" is inside the deleted directory \"del\", which is not part of this commit.",
      { blocker: "deleted-ancestor-not-selected", path: "del/f1.txt", relatedPath: "del" },
    );

    expect(presentHttpError(blocked)).toMatchObject({
      code: "OPERATION_PLAN_BLOCKED",
      httpStatus: 422,
      args: { blocker: "deleted-ancestor-not-selected", path: "del/f1.txt", relatedPath: "del" },
      source: "typed",
    });
  });
});
