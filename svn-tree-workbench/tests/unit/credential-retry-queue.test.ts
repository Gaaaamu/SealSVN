import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  credentialRetryFailureDetail,
  credentialRetryFailureMessage,
  runCredentialRetryQueue,
} from "../../ui/src/lib/credential-retry-queue.js";
import { createTranslator } from "../../ui/src/i18n/index.js";

describe("credential retry queue", () => {
  it("continues in FIFO order after an earlier retry fails", async () => {
    const events: string[] = [];
    const failure = new Error("first failed");

    const failures = await runCredentialRetryQueue([
      {
        run: async () => {
          events.push("first:start");
          await Promise.resolve();
          events.push("first:end");
          throw failure;
        },
      },
      {
        run: async () => {
          events.push("second:start");
          await Promise.resolve();
          events.push("second:end");
        },
      },
      {
        run: async () => {
          events.push("third:start");
          events.push("third:end");
        },
      },
    ]);

    expect(events).toEqual([
      "first:start",
      "first:end",
      "second:start",
      "second:end",
      "third:start",
      "third:end",
    ]);
    expect(failures).toEqual([{ index: 0, error: failure }]);
  });

  it("preserves the queue order of multiple failures", async () => {
    const first = new Error("first");
    const third = new Error("third");

    const failures = await runCredentialRetryQueue([
      { run: async () => { throw first; } },
      { run: async () => undefined },
      { run: async () => { throw third; } },
    ]);

    expect(failures).toEqual([
      { index: 0, error: first },
      { index: 2, error: third },
    ]);
  });

  it("runs retry-owned cancellation cleanup when a retry fails", async () => {
    const cancelled: string[] = [];
    const failures = await runCredentialRetryQueue([
      {
        run: async () => { throw new Error("retry failed"); },
        cancel: () => { cancelled.push("first"); },
      },
      {
        run: async () => undefined,
        cancel: () => { cancelled.push("second"); },
      },
    ]);

    expect(failures).toHaveLength(1);
    expect(cancelled).toEqual(["first"]);
  });

  it("returns a catalog key and a safe diagnostic instead of a bare sentence", () => {
    const secretValue = "secret-password-like-value";

    expect(credentialRetryFailureMessage([])).toBeUndefined();
    // the sentence comes from the catalog, so this returns the key and
    // the count; the raw SVN diagnostic is carried separately and kept verbatim.
    expect(credentialRetryFailureMessage([
      { index: 0, error: new Error("Repository remains unavailable.") },
    ])).toEqual({ key: "credential.retry.partialOne", count: 1 });
    expect(credentialRetryFailureDetail([
      { index: 0, error: new Error("Repository remains unavailable.") },
    ])).toBe("Repository remains unavailable.");

    expect(credentialRetryFailureMessage([
      { index: 0, error: new Error("First failure.") },
      { index: 2, error: new Error("Third failure.") },
    ])).toEqual({ key: "credential.retry.partialMany", count: 2 });

    // A non-Error rejection is never rendered: it could be anything at all.
    const secret = [{ index: 0, error: secretValue }];
    expect(credentialRetryFailureMessage(secret)).toEqual({ key: "credential.retry.partialOne", count: 1 });
    expect(credentialRetryFailureDetail(secret)).toBeUndefined();
  });

  it("renders the partial-retry notice from the catalog in both locales", async () => {
    const [english, chinese] = await Promise.all([
      Promise.resolve(createTranslator("en-US")),
      Promise.resolve(createTranslator("zh-CN")),
    ]);
    const partial = credentialRetryFailureMessage([{ index: 0, error: new Error("diagnostic") }])!;
    const many = credentialRetryFailureMessage([
      { index: 0, error: new Error("diagnostic") },
      { index: 1, error: new Error("other") },
    ])!;

    expect(english(partial.key, { count: partial.count, detail: "diagnostic" }))
      .toContain("could not be retried: diagnostic");
    expect(chinese(partial.key, { count: partial.count, detail: "diagnostic" }))
      .toContain("无法重试：diagnostic");
    expect(chinese(many.key, { count: many.count, detail: "diagnostic" }))
      .toContain("2 个待处理操作");
  });

  it("reports retry failures through the credential task's notice channel", async () => {
    // A refactor moved the submission and the waiting queue into the credential
    // hook so the scope rows and the queue can never be wired separately; the
    // notice contract moved with it.
    const hook = await readFile(path.resolve("ui/src/hooks/useCredentialTask.ts"), "utf8");
    const submit = hook.match(
      /const submit = useCallback\([\s\S]*?\n  \}, \[[^\]]*\]\);/u,
    )?.[0] ?? "";
    const queue = hook.match(
      /const runRetryQueue = useCallback\([\s\S]*?\n  \}, \[[^\]]*\]\);/u,
    )?.[0] ?? "";

    expect(submit).toContain("retries.current = []");
    expect(submit).toContain("await runRetryQueue(queued)");
    expect(queue).toContain("await runCredentialRetryQueue(queued)");
    // The notice is translated from the key, and the raw diagnostic is appended
    // as an argument rather than baked into an English sentence.
    expect(queue).toContain('onNotice(translate(partial.key, { count: partial.count, detail: detail ?? "" }), "error")');
    expect(hook).not.toContain("await retry.run()");
  });
});
