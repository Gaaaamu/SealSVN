import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  normalizeWriteRevision,
  type WriteRevisionOperation,
} from "../../server/src/operation-revision.js";

// Each write operation lives in its own module; the service keeps dispatch.
const sourceUrls = [
  "../../server/src/operations/checkout.ts",
  "../../server/src/operations/update.ts",
  "../../server/src/operations/switch.ts",
  "../../server/src/svn-service.ts",
].map((relativePath) => new URL(relativePath, import.meta.url));

describe("write operation revision", () => {
  it("accepts only HEAD or a positive safe integer", () => {
    expect(normalizeWriteRevision(undefined, "Checkout")).toBe("HEAD");
    expect(normalizeWriteRevision(" head ", "Update")).toBe("HEAD");
    expect(normalizeWriteRevision("1", "Switch")).toBe("1");
    expect(normalizeWriteRevision("0007", "Checkout")).toBe("0007");
    expect(normalizeWriteRevision(String(Number.MAX_SAFE_INTEGER), "Update"))
      .toBe(String(Number.MAX_SAFE_INTEGER));

    const invalid = [
      "",
      "0",
      "-1",
      "+1",
      "1.5",
      "1e3",
      "１",
      String(Number.MAX_SAFE_INTEGER + 1),
      "9".repeat(400),
    ];
    for (const operation of ["Checkout", "Update", "Switch"] satisfies WriteRevisionOperation[]) {
      for (const value of invalid) {
        expect(() => normalizeWriteRevision(value, operation), `${operation}: ${value.slice(0, 32)}`)
          .toThrow(`${operation} revision must be HEAD or a positive safe integer.`);
      }
    }
  });

  it("wires Checkout, Update, and Switch to the shared parser", async () => {
    const source = (await Promise.all(sourceUrls.map((url) => readFile(url, "utf8")))).join("\n");

    expect(source.match(
      /const revisionInput = normalizeWriteRevision\(request\.revision, "(?:Checkout|Update|Switch)"\);/gu,
    ))
      .toEqual([
        'const revisionInput = normalizeWriteRevision(request.revision, "Checkout");',
        'const revisionInput = normalizeWriteRevision(request.revision, "Update");',
        'const revisionInput = normalizeWriteRevision(request.revision, "Switch");',
      ]);
    expect(source).not.toContain("positive revision number");
  });
});
