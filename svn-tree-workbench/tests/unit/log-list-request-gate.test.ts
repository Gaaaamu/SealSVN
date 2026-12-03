import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  beginLogListRequest,
  createLogListRequestGate,
  finishLogListRequest,
  invalidateLogListRequests,
  logListRequestIsCurrent,
} from "../../ui/src/lib/log-list-request-gate.js";

describe("log list request gate", () => {
  it("lets a newer page replace and abort an older page", () => {
    const gate = createLogListRequestGate();
    const first = beginLogListRequest(gate, "page")!;
    const second = beginLogListRequest(gate, "page")!;

    expect(first.controller.signal.aborted).toBe(true);
    expect(logListRequestIsCurrent(gate, first)).toBe(false);
    expect(logListRequestIsCurrent(gate, second)).toBe(true);
  });

  it("lets an initial load replace a page but blocks pages while initial loading is active", () => {
    const gate = createLogListRequestGate();
    const page = beginLogListRequest(gate, "page")!;
    const initial = beginLogListRequest(gate, "initial")!;

    expect(page.controller.signal.aborted).toBe(true);
    expect(beginLogListRequest(gate, "page")).toBeUndefined();
    expect(logListRequestIsCurrent(gate, initial)).toBe(true);
  });

  it("does not let a stale finish clear a newer active request", () => {
    const gate = createLogListRequestGate();
    const first = beginLogListRequest(gate, "page")!;
    const initial = beginLogListRequest(gate, "initial")!;

    finishLogListRequest(gate, first);

    expect(beginLogListRequest(gate, "page")).toBeUndefined();
    expect(logListRequestIsCurrent(gate, initial)).toBe(true);
  });

  it("keeps a finished ticket eligible for auth retry only until it is superseded", () => {
    const gate = createLogListRequestGate();
    const ticket = beginLogListRequest(gate, "initial")!;

    finishLogListRequest(gate, ticket);
    expect(logListRequestIsCurrent(gate, ticket)).toBe(true);

    const next = beginLogListRequest(gate, "initial")!;
    expect(logListRequestIsCurrent(gate, ticket)).toBe(false);
    expect(logListRequestIsCurrent(gate, next)).toBe(true);
  });

  it("invalidates a queued auth retry after its request has finished", () => {
    const gate = createLogListRequestGate();
    const ticket = beginLogListRequest(gate, "initial")!;

    finishLogListRequest(gate, ticket);
    invalidateLogListRequests(gate);

    expect(logListRequestIsCurrent(gate, ticket)).toBe(false);
  });

  it("invalidates and aborts requests during cleanup", () => {
    const gate = createLogListRequestGate();
    const ticket = beginLogListRequest(gate, "initial")!;

    invalidateLogListRequests(gate);

    expect(ticket.controller.signal.aborted).toBe(true);
    expect(logListRequestIsCurrent(gate, ticket)).toBe(false);
    expect(gate.active).toBeUndefined();
  });

  it("wires both LogView list paths through the shared gate and AbortSignal", async () => {
    const logView = await readFile(path.resolve("ui/src/components/LogView.tsx"), "utf8");
    const initial = logView.match(
      /const loadInitial = useCallback\([\s\S]*?\n  \}, \[api, onAuthRequired\]\);/u,
    )?.[0] ?? "";
    const page = logView.match(
      /const loadMore = useCallback\([\s\S]*?\n  \}, \[api, onAuthRequired\]\);/u,
    )?.[0] ?? "";

    expect(logView.match(/beginLogListRequest\(listRequestGate\.current, "initial"\)/gu)).toHaveLength(1);
    expect(logView.match(/beginLogListRequest\(listRequestGate\.current, "page"\)/gu)).toHaveLength(1);
    expect(logView.match(/ticket\.controller\.signal/gu)).toHaveLength(2);
    expect(logView).toContain("return () => invalidateLogListRequests(listRequestGate.current)");
    expect(logView).toContain("disabled={loadingMore}");
    for (const requestBlock of [initial, page]) {
      expect(requestBlock.match(
        /logListRequestIsCurrent\(listRequestGate\.current, ticket\)/gu,
      )).toHaveLength(4);
      expect(requestBlock).toMatch(
        /await api\.log\([\s\S]*?if \(!logListRequestIsCurrent\(listRequestGate\.current, ticket\)\) return;[\s\S]*?set/u,
      );
      expect(requestBlock).toMatch(
        /catch \(error\) \{\s*if \(!logListRequestIsCurrent\(listRequestGate\.current, ticket\)\) return;/u,
      );
      expect(requestBlock).toMatch(
        /onAuthRequired\(async \(\) => \{\s*if \(!logListRequestIsCurrent\(listRequestGate\.current, ticket\)\) return;/u,
      );
      expect(requestBlock).toMatch(
        /finally \{\s*if \(logListRequestIsCurrent\(listRequestGate\.current, ticket\)\) setLoading(?:More)?\(false\);/u,
      );
    }
  });

  it("keeps list and detail failures inline and retries the exact failed request", async () => {
    const logView = await readFile(path.resolve("ui/src/components/LogView.tsx"), "utf8");
    const app = await readFile(path.resolve("ui/src/App.tsx"), "utf8");
    const initial = logView.match(
      /const loadInitial = useCallback\([\s\S]*?\n  \}, \[api, onAuthRequired\]\);/u,
    )?.[0] ?? "";
    const page = logView.match(
      /const loadMore = useCallback\([\s\S]*?\n  \}, \[api, onAuthRequired\]\);/u,
    )?.[0] ?? "";
    const detailEffect = logView.match(
      /useEffect\(\(\) => \{\s*const requestId = detailRequestId[\s\S]*?\n  \}, \[api, detailRequestAttempt, onAuthRequired, selectedRevision\]\);/u,
    )?.[0] ?? "";
    const logViewInvocation = app.match(/<LogView[\s\S]*?\/>/u)?.[0] ?? "";

    expect(initial).toContain('setInitialError(requestErrorMessage(error, "log.loadError"))');
    expect(initial).toContain(
      "page.entries.some((entry) => entry.revision === current)",
    );
    expect(initial).toMatch(
      /\} else \{\s*setSelectedRevision\(undefined\);\s*setDetail\(undefined\);/u,
    );
    expect(page).toContain("async function requestLogPage(fromRevision: number)");
    expect(page).toContain("fromRevision,");
    expect(page).toContain("await requestLogPage(fromRevision)");
    expect(logView).toContain("onClick={() => void loadMore(pageError.fromRevision)}");
    expect(logView).not.toContain("fromRevision = nextRevision");

    expect(detailEffect).toContain("setDetailLoading(true)");
    expect(detailEffect).toContain('setDetailError(requestErrorMessage(error, "log.revisionError"))');
    expect(detailEffect).toMatch(
      /onAuthRequired\(async \(\) => \{\s*if \(!requestIsCurrent\(\)\) return;\s*await loadDetail\(\);/u,
    );
    expect(logView).toContain("setDetailRequestAttempt((current) => current + 1)");

    expect(logView).toContain('t("log.empty")');
    expect(logView).toContain('t("log.noMatch")');
    expect(logView).toContain('t("log.selectRevision")');
    expect(logView).toContain('t("log.loadFailed", { error: initialError })');
    expect(logView).toContain('t("log.olderFailed", { error: pageError.message })');
    expect(logView).toContain('t("log.revisionLoadFailed", { revision: selectedRevision, error: detailError })');
    expect(logView).not.toContain("onNotice");
    expect(logViewInvocation).not.toContain("onNotice=");
  });

  it("lets the retryable revision diff request own its loading transition", async () => {
    const logView = await readFile(path.resolve("ui/src/components/LogView.tsx"), "utf8");
    const diffEffect = logView.match(
      /useEffect\(\(\) => \{[\s\S]*?const loadRevisionDiff = async \(\): Promise<void> => \{[\s\S]*?\n  \}, \[api, revisionDiffVisible, selectedRevision\]\);/u,
    )?.[0] ?? "";
    const retryableRequest = diffEffect.match(
      /const loadRevisionDiff = async \(\): Promise<void> => \{[\s\S]*?\n    \};/u,
    )?.[0] ?? "";

    expect(diffEffect.match(/setDiffLoading\(true\)/gu)).toHaveLength(1);
    expect(retryableRequest).toMatch(
      /setDiffLoading\(true\);\s*try \{\s*const nextDiff = await api\.revisionDiff/u,
    );
    expect(retryableRequest).toContain("onAuthRequired(loadRevisionDiff)");
  });
});
