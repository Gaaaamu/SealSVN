import { screen } from "@testing-library/preact";
import { act } from "preact/test-utils";
import { useMemo, useState } from "preact/hooks";
import { describe, expect, it, vi } from "vitest";
import { useCommitConfirmation } from "../src/hooks/useCommitConfirmation";
import { renderWorkbench } from "./render-workbench";

interface HarnessHandle {
  bumpContext: () => void;
  startPreview: () => Promise<void>;
}

function commitPreview(paths: string[]) {
  return {
    previewId: `preview-${paths.join("-")}`,
    expiresAt: "2026-09-01T01:00:00.000Z",
    message: "msg",
    paths,
    snapshotHash: "hash",
    plan: undefined,
  };
}

function Harness({ handle }: { handle: { current?: HarnessHandle } }) {
  const [nonce, setNonce] = useState(0);
  const context = useMemo(() => Object.freeze({ nonce }), [nonce]);
  const controller = useCommitConfirmation({
    api: {
      previewCommit: vi.fn(async (paths: string[]) => commitPreview(paths)),
    } as never,
    context,
    stateContext: { scopeId: "race-fixture-scope", repositoryUuid: "uuid" },
    t: ((key: string) => key) as never,
    onNotice: () => undefined,
    onRefresh: async () => undefined,
    onJobStarted: () => undefined,
    onAuthRequired: () => undefined,
    onAcquireWriteIntent: (key: string, existing?: Readonly<object>) => existing ?? Object.freeze({ key }),
    onReleaseWriteIntent: () => undefined,
  });
  handle.current = {
    bumpContext: () => setNonce((current) => current + 1),
    startPreview: () => controller.previewCommit(["a.txt"], "msg"),
  };
  return <div data-testid="confirmation-state">{controller.confirmation ? "open" : "closed"}</div>;
}

const confirmationState = () => screen.getByTestId("confirmation-state").textContent;

describe("commit confirmation context invalidation", () => {
  it("keeps a preview started against the current context when the invalidation effect flushes late", async () => {
    const handle: { current?: HarnessHandle } = {};
    renderWorkbench(() => <Harness handle={handle} />, { api: {}, session: {} });

    // Open a first confirmation.
    await act(async () => {
      await handle.current!.startPreview();
    });
    expect(confirmationState()).toBe("open");

    // Change the context (e.g. the draft changed) and let the render commit…
    handle.current!.bumpContext();
    await act(async () => {
      await Promise.resolve();
    });
    // …then start a new preview against the new context immediately: the
    // context-invalidation effect flushes only on the next paint, after this
    // request already runs.
    const pending = handle.current!.startPreview();
    await act(async () => {
      await pending;
    });

    // The late-flushing effect must not kill the preview that already started
    // against the new context.
    expect(confirmationState()).toBe("open");
  });

  it("still invalidates an open confirmation when the context changes without new work", async () => {
    const handle: { current?: HarnessHandle } = {};
    renderWorkbench(() => <Harness handle={handle} />, { api: {}, session: {} });

    await act(async () => {
      await handle.current!.startPreview();
    });
    expect(confirmationState()).toBe("open");

    await act(async () => {
      handle.current!.bumpContext();
    });
    expect(confirmationState()).toBe("closed");
  });
});
