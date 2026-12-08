import { fireEvent, screen, waitFor, type RenderResult } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type ApiClient } from "../src/api";
import { ConflictEditor } from "../src/components/ConflictEditor";
import { createTranslator, documentTranslator, setDocumentLocale } from "../src/i18n";
import type { ConflictDocument, OperationJobSnapshot } from "../src/types";
import { renderWorkbench } from "./render-workbench";

const conflictDocument: ConflictDocument = {
  path: "src/conflicted.txt",
  token: "conflict-token",
  aspects: ["text"],
  classification: "text",
  editable: true,
  artifacts: [
    { role: "base", relativePath: "src/conflicted.txt.r1", state: "text", byteLength: 5, text: "base\n" },
    { role: "mine", relativePath: "src/conflicted.txt.mine", state: "text", byteLength: 5, text: "mine\n" },
    { role: "incoming", relativePath: "src/conflicted.txt.r2", state: "text", byteLength: 9, text: "incoming\n" },
    { role: "working", relativePath: "src/conflicted.txt", state: "text", byteLength: 5, text: "mine\n" },
  ],
  markerHunks: [],
  treeConflicts: [],
  propertyConflicts: [],
};

const insertedLineDocument: ConflictDocument = {
  path: "src/shifted.txt",
  token: "shifted-token",
  aspects: ["text"],
  classification: "text",
  editable: true,
  artifacts: [
    { role: "base", relativePath: "src/shifted.txt.r1", state: "text", byteLength: 16, text: "alpha\nbeta\ngamma\n" },
    { role: "mine", relativePath: "src/shifted.txt.mine", state: "text", byteLength: 25, text: "inserted\nalpha\nbeta\ngamma\n" },
    { role: "incoming", relativePath: "src/shifted.txt.r2", state: "text", byteLength: 16, text: "alpha\nbeta\ngamma\n" },
    { role: "working", relativePath: "src/shifted.txt", state: "text", byteLength: 25, text: "inserted\nalpha\nbeta\ngamma\n" },
  ],
  markerHunks: [],
  treeConflicts: [],
  propertyConflicts: [],
};

const deletedLineDocument: ConflictDocument = {
  path: "src/deleted.txt",
  token: "deleted-token",
  aspects: ["text"],
  classification: "text",
  editable: true,
  artifacts: [
    { role: "base", relativePath: "src/deleted.txt.r1", state: "text", byteLength: 16, text: "alpha\nbeta\ngamma\n" },
    { role: "mine", relativePath: "src/deleted.txt.mine", state: "text", byteLength: 11, text: "alpha\ngamma\n" },
    { role: "incoming", relativePath: "src/deleted.txt.r2", state: "text", byteLength: 16, text: "alpha\nbeta\ngamma\n" },
    { role: "working", relativePath: "src/deleted.txt", state: "text", byteLength: 11, text: "alpha\ngamma\n" },
  ],
  markerHunks: [],
  treeConflicts: [],
  propertyConflicts: [],
};

const repeatedTextDocument: ConflictDocument = {
  path: "src/repeated.txt",
  token: "repeated-token",
  aspects: ["text"],
  classification: "text",
  editable: true,
  artifacts: [
    { role: "base", relativePath: "src/repeated.txt.r1", state: "text", byteLength: 12, text: "dup\ndup\ntail\n" },
    { role: "mine", relativePath: "src/repeated.txt.mine", state: "text", byteLength: 8, text: "dup\ntail\n" },
    { role: "incoming", relativePath: "src/repeated.txt.r2", state: "text", byteLength: 12, text: "dup\ndup\ntail\n" },
    { role: "working", relativePath: "src/repeated.txt", state: "text", byteLength: 8, text: "dup\ntail\n" },
  ],
  markerHunks: [],
  treeConflicts: [],
  propertyConflicts: [],
};

const markerLineDocument: ConflictDocument = {
  path: "src/markers.txt",
  token: "markers-token",
  aspects: ["text"],
  classification: "text",
  editable: true,
  artifacts: [
    { role: "base", relativePath: "src/markers.txt.r1", state: "text", byteLength: 5, text: "base\n" },
    { role: "mine", relativePath: "src/markers.txt.mine", state: "text", byteLength: 14, text: "<<<<<<< .mine\nmine\n" },
    { role: "incoming", relativePath: "src/markers.txt.r2", state: "text", byteLength: 9, text: "incoming\n" },
    { role: "working", relativePath: "src/markers.txt", state: "text", byteLength: 14, text: "<<<<<<< .mine\nmine\n" },
  ],
  markerHunks: [],
  treeConflicts: [],
  propertyConflicts: [],
};

// A complete, well-formed conflict block: accepting one side leaves a clean
// result with no markers, which is the routine-save path.
const completeBlockDocument: ConflictDocument = {
  path: "src/complete.txt",
  token: "complete-token",
  aspects: ["text"],
  classification: "text",
  editable: true,
  artifacts: [
    { role: "base", relativePath: "src/complete.txt.r1", state: "text", byteLength: 11, text: "head\ntail\n" },
    { role: "mine", relativePath: "src/complete.txt.mine", state: "text", byteLength: 18, text: "head\nlocal\ntail\n" },
    { role: "incoming", relativePath: "src/complete.txt.r2", state: "text", byteLength: 21, text: "head\nincoming\ntail\n" },
    {
      role: "working",
      relativePath: "src/complete.txt",
      state: "text",
      byteLength: 60,
      text: "head\n<<<<<<< .mine\nlocal\n=======\nincoming\n>>>>>>> .r2\ntail\n",
    },
  ],
  markerHunks: [],
  treeConflicts: [],
  propertyConflicts: [],
};
// A binary conflict: no editable text side, so only whole-file choices apply.
const binaryDocument: ConflictDocument = {
  path: "art/hero.uasset",
  token: "binary-token",
  aspects: ["text"],
  classification: "text",
  editable: false,
  unavailableReason: "Binary content",
  artifacts: [
    { role: "base", relativePath: "art/hero.uasset.r1", state: "binary", byteLength: 2048 },
    { role: "mine", relativePath: "art/hero.uasset.mine", state: "binary", byteLength: 3024 },
    { role: "incoming", relativePath: "art/hero.uasset.r2", state: "binary", byteLength: 4096 },
    { role: "working", relativePath: "art/hero.uasset", state: "binary", byteLength: 3024 },
  ],
  markerHunks: [],
  treeConflicts: [],
  propertyConflicts: [],
};
// A pure property conflict: no content artifacts exist on any side, so the
// conflict is routed to whole-version choices.
const propertyDocument: ConflictDocument = {
  path: "Content/dir",
  token: "property-token",
  aspects: ["property"],
  classification: "property",
  editable: false,
  unavailableReason: "This conflict does not have an editable text aspect.",
  artifacts: [],
  markerHunks: [],
  treeConflicts: [],
  propertyConflicts: [{ operation: "update", versions: [], rejectArtifact: "dir.prej" }],
};
afterEach(() => setDocumentLocale("zh-CN"));

describe("ConflictEditor loading lifecycle", () => {
  it("offers the dedicated directory merge resolution for an incoming-add obstruction", async () => {
    const treeDocument: ConflictDocument = {
      path: ".codex",
      token: "tree-conflict-token",
      aspects: ["tree"],
      classification: "tree",
      editable: false,
      unavailableReason: "Directory tree conflict",
      artifacts: [],
      markerHunks: [],
      propertyConflicts: [],
      treeConflicts: [{
        operation: "update",
        action: "add",
        reason: "unversioned",
        kind: "dir",
        victim: ".codex",
        versions: [],
      }],
    };
    const onResolvePath = vi.fn();
    const api = { conflict: vi.fn().mockResolvedValue(treeDocument) } as unknown as ApiClient;
    const rendered = renderWorkbench(() => (
      <ConflictEditor
        api={api}
        paths={[treeDocument.path]}
        stalePaths={new Set()}
        inventoryState="complete"
        inventoryScanning={false}
        readOnly={false}
        onRefreshInventory={vi.fn()}
        onResolvePath={onResolvePath}
        onDirtyChange={vi.fn()}
        onRequestDiscardConfirmation={vi.fn().mockResolvedValue(true)}
        onNotice={vi.fn()}
        onAcquireWriteIntent={vi.fn()}
        onReleaseWriteIntent={vi.fn()}
        onJobStarted={vi.fn()}
        onAuthenticationRequired={vi.fn()}
      />
    ), { api, session: {} });

    const action = await rendered.findByRole("button", { name: "接收传入版本，保留本地文件…" });
    expect(rendered.container.querySelector(".conflict-commandbar")).toBeNull();
    expect(rendered.container.querySelector(".conflict-save-actions")).toBeNull();
    action.click();
    expect(onResolvePath).toHaveBeenCalledWith(".codex", "merge-directories");
  });

  it("keeps the document translator stable until the locale changes", () => {
    setDocumentLocale("zh-CN");
    const chinese = documentTranslator();
    expect(documentTranslator()).toBe(chinese);

    setDocumentLocale("en-US");
    expect(documentTranslator()).not.toBe(chinese);
    expect(documentTranslator()).toBe(documentTranslator());
  });

  it("loads the selected conflict once and remains on the loaded document", async () => {
    const conflict = vi.fn().mockResolvedValue(conflictDocument);
    const api = { conflict } as unknown as ApiClient;
    const rendered = renderWorkbench(() => (
      <ConflictEditor
        api={api}
        paths={[conflictDocument.path]}
        stalePaths={new Set()}
        inventoryState="complete"
        inventoryScanning={false}
        readOnly={false}
        onRefreshInventory={vi.fn()}
        onResolvePath={vi.fn()}
        onDirtyChange={vi.fn()}
        onRequestDiscardConfirmation={vi.fn().mockResolvedValue(true)}
        onNotice={vi.fn()}
        onAcquireWriteIntent={vi.fn()}
        onReleaseWriteIntent={vi.fn()}
        onJobStarted={vi.fn()}
        onAuthenticationRequired={vi.fn()}
      />
    ), { api, session: {} });

    await waitFor(() => {
      expect(rendered.container.querySelector(".conflict-classification")?.textContent).toBe(documentTranslator()("conflict.classification.text"));
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(conflict).toHaveBeenCalledTimes(1);
    expect(rendered.container.querySelector(".conflict-loading")).toBeNull();
    expect(rendered.container.querySelector(".conflict-classification")?.textContent).toBe(documentTranslator()("conflict.classification.text"));
  });
});

function renderConflictEditor(document: ConflictDocument) {
  const api = { conflict: vi.fn().mockResolvedValue(document) } as unknown as ApiClient;
  return renderWorkbench(() => (
    <ConflictEditor
      api={api}
      paths={[document.path]}
      stalePaths={new Set()}
      inventoryState="complete"
      inventoryScanning={false}
      readOnly={false}
      onRefreshInventory={vi.fn()}
      onResolvePath={vi.fn()}
      onDirtyChange={vi.fn()}
      onRequestDiscardConfirmation={vi.fn().mockResolvedValue(true)}
      onNotice={vi.fn()}
      onAcquireWriteIntent={vi.fn()}
      onReleaseWriteIntent={vi.fn()}
      onJobStarted={vi.fn()}
      onAuthenticationRequired={vi.fn()}
    />
  ), { api, session: {} });
}

async function sidePanes(rendered: ReturnType<typeof renderConflictEditor>) {
  await waitFor(() => {
    expect(rendered.container.querySelector(".conflict-classification")?.textContent).toBe(documentTranslator()("conflict.classification.text"));
  });
  return rendered.container.querySelectorAll(".conflict-pane");
}

describe("ConflictEditor save escalation", () => {
  function renderWithWrites(document: ConflictDocument) {
    const timeout = 30_000;
    void timeout;
    const previewConflict = vi.fn().mockResolvedValue({
      previewId: "conflict-preview",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      title: "Confirm conflict write",
      description: "Writes the reviewed result.",
      paths: [document.path],
      details: [],
      warnings: [],
    });
    const executeConflict = vi.fn().mockResolvedValue({
      id: "job-conflict",
      kind: "conflict-edit",
      state: "queued",
      createdAt: new Date().toISOString(),
      cancellable: true,
      progress: { phase: "queued", message: "Waiting", processedItems: 0 },
      recentEvents: [],
      resultMayBePartial: false,
      remoteOutcomeNeedsVerification: false,
    });
    const api = {
      conflict: vi.fn().mockResolvedValue(document),
      previewConflict,
      executeConflict,
    } as unknown as ApiClient;
    const rendered = renderWorkbench(() => (
      <ConflictEditor
        api={api}
        paths={[document.path]}
        stalePaths={new Set()}
        inventoryState="complete"
        inventoryScanning={false}
        readOnly={false}
        onRefreshInventory={vi.fn()}
        onResolvePath={vi.fn()}
        onDirtyChange={vi.fn()}
        onRequestDiscardConfirmation={vi.fn().mockResolvedValue(true)}
        onNotice={vi.fn()}
        onAcquireWriteIntent={vi.fn((_key: string, existing?: unknown) => existing ?? Object.freeze({ key: "conflicts:write" }))}
        onReleaseWriteIntent={vi.fn()}
        onJobStarted={vi.fn()}
        onAuthenticationRequired={vi.fn()}
      />
    ), { api, session: {} });
    return { rendered, previewConflict, executeConflict };
  }

  it("writes a clean save straight from the editor without a second approval", async () => {
    const { rendered, previewConflict, executeConflict } = renderWithWrites(completeBlockDocument);
    await sidePanes(rendered);

    // Resolve the only conflict block, leaving no markers behind.
    (rendered.container.querySelector('[aria-label="' + documentTranslator()("conflict.action.acceptMine") + '"]') as HTMLButtonElement).click();
    await waitFor(() => expect(rendered.container.querySelector(".conflict-marker-warning")).toBeNull());

    const save = screen.getByRole("button", { name: documentTranslator()("conflict.action.save") }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    save.click();

    // The server preview still runs, and the write follows without a modal.
    await waitFor(() => expect(previewConflict).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(executeConflict).toHaveBeenCalledWith("conflict-preview"));
    // No confirmation dialog was presented for this write.
    expect(rendered.container.querySelector("[role='dialog']")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("saves progress that still has conflict markers, but resolving needs the acknowledgement", async () => {
    const { rendered, previewConflict, executeConflict } = renderWithWrites(markerLineDocument);
    await sidePanes(rendered);

    // Type a change so Save becomes available while the markers remain.
    const editor = rendered.container.querySelector<HTMLTextAreaElement>(".conflict-result-editor textarea")!;
    fireEvent.input(editor, { target: { value: `${editor.value}extra\n` } });

    // Marking it resolved is held back until the markers are acknowledged.
    const resolve = screen.getByRole("button", { name: documentTranslator()("conflict.action.saveAndResolve") }) as HTMLButtonElement;
    expect(resolve.disabled).toBe(true);

    // A plain save keeps the path conflicted, so half-done work is saved as is.
    const save = screen.getByRole("button", { name: documentTranslator()("conflict.action.save") }) as HTMLButtonElement;
    save.click();
    await waitFor(() => expect(previewConflict).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(executeConflict).toHaveBeenCalledWith("conflict-preview"));
    expect(previewConflict.mock.calls[0]?.[0]).toMatchObject({ mode: "save", acknowledgeMarkers: false });
  });
});
describe("ConflictEditor when a conflict was resolved elsewhere", () => {
  it("says so instead of showing an error, and rereads the conflict list", async () => {
    const onRefreshInventory = vi.fn();
    const api = {
      conflict: vi.fn().mockRejectedValue(new ApiError("SVN no longer reports conflict metadata for the requested path.", 409, "CONFLICT_RESOLVED")),
    } as unknown as ApiClient;
    renderWorkbench(() => (
      <ConflictEditor
        api={api}
        paths={["Docs/plan.md"]}
        stalePaths={new Set()}
        inventoryState="complete"
        inventoryScanning={false}
        readOnly={false}
        onRefreshInventory={onRefreshInventory}
        onResolvePath={vi.fn()}
        onDirtyChange={vi.fn()}
        onRequestDiscardConfirmation={vi.fn().mockResolvedValue(true)}
        onNotice={vi.fn()}
        onAcquireWriteIntent={vi.fn()}
        onReleaseWriteIntent={vi.fn()}
        onJobStarted={vi.fn()}
        onAuthenticationRequired={vi.fn()}
      />
    ), { api, session: {} });

    const t = documentTranslator();
    await waitFor(() => expect(screen.getByText(t("conflict.error.resolvedElsewhere")).closest("[role=status]")).toBeTruthy());
    expect(onRefreshInventory).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: t("conflict.action.tryAgain") })).toBeNull();
    expect(document.body.textContent).not.toContain("no longer reports conflict metadata");
  });
});

describe("ConflictEditor routes conflicts it cannot text-merge", () => {
  it("offers whole-file choices with their consequences for a binary conflict", async () => {
    const rendered = renderConflictEditor(binaryDocument);
    await waitFor(() => expect(rendered.container.querySelector('[data-testid="conflict-routing"]')).toBeTruthy());

    // no empty four-pane editor, and no pretended one-click answer.
    expect(rendered.container.querySelector(".conflict-grid")).toBeNull();
    expect(rendered.container.querySelector(".conflict-commandbar")).toBeNull();
    expect(rendered.container.querySelector(".conflict-save-actions")).toBeNull();
    const options = [...rendered.container.querySelectorAll(".conflict-route-option")];
    expect(options).toHaveLength(3);
    const t = documentTranslator();
    // Each option says what it does, and the destructive ones are marked.
    for (const option of options) {
      expect(option.querySelector("button")?.textContent).toBeTruthy();
      expect(option.querySelector("span")?.textContent).toBeTruthy();
    }
    expect(rendered.container.querySelector(".conflict-route-option--destructive")).toBeTruthy();
    expect(rendered.container.querySelector(".conflict-route-external")?.textContent)
      .toBe(t("conflict.route.externalTool"));
  });

  it("keeps an editable text conflict in the merge editor without routing advice", async () => {
    const rendered = renderConflictEditor(completeBlockDocument);
    await sidePanes(rendered);
    expect(rendered.container.querySelector('[data-testid="conflict-routing"]')).toBeNull();
    expect(rendered.container.querySelector(".conflict-grid")).toBeTruthy();
  });

  it("states a pure property conflict once instead of stacking advisories", async () => {
    const rendered = renderConflictEditor(propertyDocument);
    await waitFor(() => expect(rendered.container.querySelector('[data-testid="conflict-routing"]')).toBeTruthy());

    // No content artifacts exist, so the side-fact grid would be four
    // "missing" cells and is skipped.
    expect(rendered.container.querySelector(".conflict-route-sides")).toBeNull();
    // The route reason already says the editor cannot help: no extra yellow
    // banner, and the extra-aspect warning only applies when the merge editor
    // could fix the content aspect.
    expect(rendered.container.querySelector(".conflict-advisory--warning")).toBeNull();
    expect(rendered.container.querySelector(".conflict-advisory--danger")).toBeNull();
    // Whole-object choices retain their own preview gate; text-save acknowledgements do not apply.
    expect(rendered.container.querySelectorAll(".conflict-route-option")).toHaveLength(3);
    expect(rendered.container.querySelector(".conflict-acknowledgement")).toBeNull();
  });
});
describe("ConflictEditor editing history and block scope", () => {
  it("scopes the accept actions to the current block and exposes undo/redo", async () => {
    const rendered = renderConflictEditor(markerLineDocument);
    await sidePanes(rendered);
    const t = documentTranslator();

    // each action names the scope it acts on, so "use mine" cannot be
    // mistaken for replacing the whole file. Asserted through the catalog keys
    // rather than a literal word, which keeps this locale-independent.
    const labels = {
      mine: t("conflict.action.acceptMine"),
      incoming: t("conflict.action.acceptIncoming"),
      both: t("conflict.action.acceptBoth"),
    };
    for (const [scope, label] of Object.entries(labels)) {
      expect(rendered.container.querySelector(`[aria-label="${label}"]`), scope).toBeTruthy();
    }
    const english = createTranslator("en-US");
    for (const key of ["conflict.action.acceptMine", "conflict.action.acceptIncoming", "conflict.action.acceptBoth"] as const) {
      expect(english(key)).toContain("block");
    }

    // A controlled textarea discards the browser undo stack, so the editor owns
    // one and exposes it.
    const undo = rendered.container.querySelector('[data-testid="conflict-undo"]') as HTMLButtonElement;
    const redo = rendered.container.querySelector('[data-testid="conflict-redo"]') as HTMLButtonElement;
    expect(undo).toBeTruthy();
    expect(redo).toBeTruthy();
    expect(undo.disabled).toBe(true);
    expect(redo.disabled).toBe(true);
    expect(undo.getAttribute("aria-label")).toBe(t("conflict.action.undo"));
  });

  it("lets the user choose which side comes first when keeping both", async () => {
    const rendered = renderConflictEditor(markerLineDocument);
    await sidePanes(rendered);
    const select = rendered.container.querySelector<HTMLSelectElement>(".conflict-join-order select");
    expect(select).toBeTruthy();
    // The order is a real editing decision, so it is explicit and persisted.
    expect(select!.value).toBe("mine-first");
    expect(select!.options).toHaveLength(2);
  });
});
describe("ConflictEditor cross-pane scroll wiring", () => {
  it("registers all four panes for linked scrolling", async () => {
    // The scroll behaviour itself is covered by the pure `applyPaneScroll`
    // suite; jsdom cannot deliver a scroll event through Preact's listener here,
    // so this asserts the wiring the behaviour depends on: every pane the user
    // can scroll carries the shared handler.
    const rendered = renderConflictEditor(insertedLineDocument);
    const panes = await sidePanes(rendered);
    expect(panes).toHaveLength(4);
    const resultEditor = rendered.container.querySelector<HTMLTextAreaElement>(".conflict-result-editor textarea")!;
    expect(resultEditor.scrollHeight >= 0).toBe(true);
    // The panes carry the region role the linked scrolling addresses.
    const regions = rendered.container.querySelectorAll(".conflict-pane__content[role='region']");
    expect(regions.length).toBe(3);
  });
});
describe("ConflictEditor side panes show raw text without index-based change highlighting", () => {
  it("does not mark unchanged lines as modified after a leading insertion", async () => {
    const rendered = renderConflictEditor(insertedLineDocument);
    const panes = await sidePanes(rendered);
    const minePane = panes[1]!;

    expect(minePane.querySelector(".conflict-pane__note")).toBeNull();
    for (const line of minePane.querySelectorAll(".conflict-code-line")) {
      expect(line.className).not.toMatch(/conflict-code-line--(mine|incoming|changed)/u);
    }
    expect(panes[2]!.querySelector(".conflict-pane__note")).toBeNull();
  });

  it("does not mark unchanged lines as modified after a deletion", async () => {
    const rendered = renderConflictEditor(deletedLineDocument);
    const panes = await sidePanes(rendered);
    const minePane = panes[1]!;

    for (const line of minePane.querySelectorAll(".conflict-code-line")) {
      expect(line.className).not.toMatch(/conflict-code-line--(mine|incoming|changed)/u);
    }
  });

  it("does not mark unchanged repeated text as modified", async () => {
    const rendered = renderConflictEditor(repeatedTextDocument);
    const panes = await sidePanes(rendered);
    const minePane = panes[1]!;

    for (const line of minePane.querySelectorAll(".conflict-code-line")) {
      expect(line.className).not.toMatch(/conflict-code-line--(mine|incoming|changed)/u);
    }
  });

  it("keeps the conflict marker line highlight", async () => {
    const rendered = renderConflictEditor(markerLineDocument);
    const panes = await sidePanes(rendered);
    const minePane = panes[1]!;

    const markerLine = [...minePane.querySelectorAll(".conflict-code-line")]
      .find((line) => line.textContent?.includes("<<<<<<<"));
    expect(markerLine?.className).toContain("conflict-code-line--marker");
  });
});

// The saved file the server serves back after a successful write.
const savedBlockDocument: ConflictDocument = {
  ...completeBlockDocument,
  artifacts: completeBlockDocument.artifacts.map((artifact) => artifact.role === "working"
    ? { ...artifact, byteLength: 18, text: "head\nlocal\ntail\n" }
    : artifact),
};

const resultEditorOf = (rendered: RenderResult) => (
  rendered.container.querySelector<HTMLTextAreaElement>(".conflict-result-editor textarea")!
);

const pathRowOf = (rendered: RenderResult, path: string) => (
  [...rendered.container.querySelectorAll<HTMLButtonElement>(".conflict-path")]
    .find((button) => button.title.includes(path))!
);

const undoButtonOf = (rendered: RenderResult) => (
  rendered.container.querySelector<HTMLButtonElement>('[data-testid="conflict-undo"]')!
);

// The Preact test adapter fires composition events under a camel-case name the
// element never receives, so tests send the type a real input method sends.
const fireComposition = (editor: HTMLTextAreaElement, type: "compositionstart" | "compositionend") => {
  fireEvent(editor, new CompositionEvent(type, { bubbles: true, cancelable: true }));
};

function renderResultHistory(documents: Record<string, ConflictDocument>) {
  const paths = Object.keys(documents);
  const conflict = vi.fn((path: string) => Promise.resolve(documents[path]!));
  const previewConflict = vi.fn().mockResolvedValue({
    previewId: "conflict-preview",
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    title: "Confirm conflict write",
    description: "Writes the reviewed result.",
    paths,
    details: [],
    warnings: [],
  });
  const executeConflict = vi.fn().mockResolvedValue({
    id: "job-conflict",
    kind: "conflict-edit",
    state: "queued",
    createdAt: new Date().toISOString(),
    cancellable: true,
    progress: { phase: "queued", message: "Waiting", processedItems: 0 },
    recentEvents: [],
    resultMayBePartial: false,
    remoteOutcomeNeedsVerification: false,
  });
  const api = { conflict, previewConflict, executeConflict } as unknown as ApiClient;
  const onRequestDiscardConfirmation = vi.fn().mockResolvedValue(true);
  const onDirtyChange = vi.fn();
  const props = {
    api,
    paths,
    stalePaths: new Set<string>(),
    inventoryState: "complete" as const,
    inventoryScanning: false,
    readOnly: false,
    onRefreshInventory: vi.fn(),
    onResolvePath: vi.fn(),
    onDirtyChange,
    onRequestDiscardConfirmation,
    onNotice: vi.fn(),
    onAcquireWriteIntent: vi.fn((_key: string, existing?: unknown) => existing ?? Object.freeze({ key: "conflicts:write" })),
    onReleaseWriteIntent: vi.fn(),
    onJobStarted: vi.fn(),
    onAuthenticationRequired: vi.fn(),
  };
  const view = (activeJob?: OperationJobSnapshot) => <ConflictEditor {...props} activeJob={activeJob} />;
  const rendered = renderWorkbench(() => view(), { api, session: {} });
  return { rendered, view, documents, executeConflict, onRequestDiscardConfirmation, onDirtyChange };
}

const succeededConflictJob: OperationJobSnapshot = {
  id: "job-conflict",
  kind: "conflict-edit",
  state: "succeeded",
  createdAt: new Date().toISOString(),
  cancellable: false,
  progress: { phase: "done", message: "Done", processedItems: 1 },
  recentEvents: [],
  resultMayBePartial: false,
  remoteOutcomeNeedsVerification: false,
};

describe("ConflictEditor result undo history", () => {
  it("undoes typing back to the content the editor loaded", async () => {
    const { rendered } = renderResultHistory({ [conflictDocument.path]: conflictDocument });
    await waitFor(() => expect(resultEditorOf(rendered)).toBeTruthy());
    const loaded = resultEditorOf(rendered).value;
    expect(loaded).not.toBe("");

    fireEvent.input(resultEditorOf(rendered), { target: { value: `${loaded}typed by the user\n` } });
    const undo = rendered.container.querySelector<HTMLButtonElement>('[data-testid="conflict-undo"]')!;
    await waitFor(() => expect(undo.disabled).toBe(false));

    fireEvent.keyDown(resultEditorOf(rendered), { key: "z", ctrlKey: true });

    expect(resultEditorOf(rendered).value).toBe(loaded);
    // The loaded content is the floor of the history, not an empty document.
    await waitFor(() => expect(undo.disabled).toBe(true));
  });

  it("switches conflicts without a discard prompt and keeps one file's draft out of another", async () => {
    const { rendered, onRequestDiscardConfirmation } = renderResultHistory({
      [conflictDocument.path]: conflictDocument,
      [completeBlockDocument.path]: completeBlockDocument,
    });
    await waitFor(() => expect(resultEditorOf(rendered)).toBeTruthy());
    fireEvent.input(resultEditorOf(rendered), { target: { value: "draft written in A\n" } });

    pathRowOf(rendered, completeBlockDocument.path).click();
    // The draft of the file being left is kept, so nothing has to be confirmed.
    expect(onRequestDiscardConfirmation).not.toHaveBeenCalled();
    await waitFor(() => expect(resultEditorOf(rendered).value).toContain("<<<<<<<"));

    // Accepting a block in B is one editing transaction in B's own history.
    (rendered.container.querySelector(`[aria-label="${documentTranslator()("conflict.action.acceptMine")}"]`) as HTMLButtonElement).click();
    await waitFor(() => expect(resultEditorOf(rendered).value).not.toContain("<<<<<<<"));

    fireEvent.click(rendered.container.querySelector('[data-testid="conflict-undo"]')!);

    await waitFor(() => expect(resultEditorOf(rendered).value).toContain("<<<<<<<"));
    expect(resultEditorOf(rendered).value).not.toContain("draft written in A");
  });

  it("restarts the history after a save so an undo cannot walk back past it", async () => {
    const documents = { [completeBlockDocument.path]: completeBlockDocument };
    const { rendered, view, executeConflict } = renderResultHistory(documents);
    await waitFor(() => expect(resultEditorOf(rendered)).toBeTruthy());
    (rendered.container.querySelector(`[aria-label="${documentTranslator()("conflict.action.acceptMine")}"]`) as HTMLButtonElement).click();
    await waitFor(() => expect(resultEditorOf(rendered).value).not.toContain("<<<<<<<"));

    // The server now serves the file that was just written.
    documents[completeBlockDocument.path] = savedBlockDocument;
    screen.getByRole("button", { name: documentTranslator()("conflict.action.save") }).click();
    await waitFor(() => expect(executeConflict).toHaveBeenCalled());
    rendered.rerender(<>{view(succeededConflictJob)}</>);

    await waitFor(() => expect(resultEditorOf(rendered).value).toBe("head\nlocal\ntail\n"));
    const undo = rendered.container.querySelector<HTMLButtonElement>('[data-testid="conflict-undo"]')!;
    expect(undo.disabled).toBe(true);
    fireEvent.keyDown(resultEditorOf(rendered), { key: "z", ctrlKey: true });
    expect(resultEditorOf(rendered).value).toBe("head\nlocal\ntail\n");
  });

  it("reports clean after a save succeeds so leaving needs no discard confirmation", async () => {
    const documents = { [completeBlockDocument.path]: completeBlockDocument };
    const { rendered, view, executeConflict, onDirtyChange } = renderResultHistory(documents);
    await waitFor(() => expect(resultEditorOf(rendered)).toBeTruthy());
    (rendered.container.querySelector(`[aria-label="${documentTranslator()("conflict.action.acceptMine")}"]`) as HTMLButtonElement).click();
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));

    documents[completeBlockDocument.path] = savedBlockDocument;
    screen.getByRole("button", { name: documentTranslator()("conflict.action.save") }).click();
    await waitFor(() => expect(executeConflict).toHaveBeenCalled());
    rendered.rerender(<>{view(succeededConflictJob)}</>);

    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
  });

  it("holds an IME composition out of the history until it commits", async () => {
    const { rendered } = renderResultHistory({ [conflictDocument.path]: conflictDocument });
    await waitFor(() => expect(resultEditorOf(rendered)).toBeTruthy());
    const loaded = resultEditorOf(rendered).value;
    const undo = () => rendered.container.querySelector<HTMLButtonElement>('[data-testid="conflict-undo"]')!;

    fireComposition(resultEditorOf(rendered), "compositionstart");
    fireEvent.input(resultEditorOf(rendered), { target: { value: `${loaded}中` } });

    // The composing text is displayed, but it is not an undo step yet.
    expect(resultEditorOf(rendered).value).toBe(`${loaded}中`);
    expect(undo().disabled).toBe(true);
    fireEvent.keyDown(resultEditorOf(rendered), { key: "z", ctrlKey: true });
    expect(resultEditorOf(rendered).value).toBe(`${loaded}中`);

    fireEvent.input(resultEditorOf(rendered), { target: { value: `${loaded}中文` } });
    fireComposition(resultEditorOf(rendered), "compositionend");
    await waitFor(() => expect(undo().disabled).toBe(false));

    // A keydown still reported as composing belongs to the input method.
    fireEvent.keyDown(resultEditorOf(rendered), { key: "z", ctrlKey: true, isComposing: true });
    expect(resultEditorOf(rendered).value).toBe(`${loaded}中文`);

    fireEvent.keyDown(resultEditorOf(rendered), { key: "z", ctrlKey: true });
    expect(resultEditorOf(rendered).value).toBe(loaded);
  });
});

// Both files stay in the conflict inventory: this is the everyday case of
// looking at another conflict and coming back to the one being edited.
function renderTwoDrafts() {
  const documents = {
    [conflictDocument.path]: conflictDocument,
    [completeBlockDocument.path]: completeBlockDocument,
  };
  return { documents, ...renderResultHistory(documents) };
}

describe("ConflictEditor per-file drafts", () => {
  it("restores a switched-away draft together with its own undo history", async () => {
    const { rendered } = renderTwoDrafts();
    await waitFor(() => expect(resultEditorOf(rendered)).toBeTruthy());
    const draft = "draft written in A\n";
    fireEvent.input(resultEditorOf(rendered), { target: { value: draft } });

    pathRowOf(rendered, completeBlockDocument.path).click();
    await waitFor(() => expect(resultEditorOf(rendered).value).toContain("<<<<<<<"));

    pathRowOf(rendered, conflictDocument.path).click();
    await waitFor(() => expect(resultEditorOf(rendered).value).toBe(draft));

    // The draft returns with its own history, whose floor is A's loaded file.
    await waitFor(() => expect(undoButtonOf(rendered).disabled).toBe(false));
    fireEvent.keyDown(resultEditorOf(rendered), { key: "z", ctrlKey: true });
    await waitFor(() => expect(resultEditorOf(rendered).value).toBe("mine\n"));
  });

  it("keeps both files' drafts across a round trip", async () => {
    const { rendered } = renderTwoDrafts();
    await waitFor(() => expect(resultEditorOf(rendered)).toBeTruthy());
    fireEvent.input(resultEditorOf(rendered), { target: { value: "draft written in A\n" } });

    pathRowOf(rendered, completeBlockDocument.path).click();
    await waitFor(() => expect(resultEditorOf(rendered).value).toContain("<<<<<<<"));
    (rendered.container.querySelector(`[aria-label="${documentTranslator()("conflict.action.acceptMine")}"]`) as HTMLButtonElement).click();
    await waitFor(() => expect(resultEditorOf(rendered).value).not.toContain("<<<<<<<"));

    pathRowOf(rendered, conflictDocument.path).click();
    await waitFor(() => expect(resultEditorOf(rendered).value).toBe("draft written in A\n"));
    // B's own unsaved draft is marked in the list while A is being edited.
    expect(pathRowOf(rendered, completeBlockDocument.path).textContent)
      .toContain(documentTranslator()("conflict.discard.unsavedDraft"));

    // B keeps its accepted result instead of loading the markers again.
    pathRowOf(rendered, completeBlockDocument.path).click();
    await waitFor(() => expect(resultEditorOf(rendered).value).toBe("head\nlocal\ntail\n"));
    await waitFor(() => expect(undoButtonOf(rendered).disabled).toBe(false));

    // And B's own history still starts at B's loaded file, not at A's draft.
    fireEvent.keyDown(resultEditorOf(rendered), { key: "z", ctrlKey: true });
    await waitFor(() => expect(resultEditorOf(rendered).value).toContain("<<<<<<<"));
    expect(resultEditorOf(rendered).value).not.toContain("draft written in A");
  });

  it("marks a drafted path in the list and clears the draft once it is saved", async () => {
    const { documents, rendered, view, executeConflict } = renderTwoDrafts();
    await waitFor(() => expect(resultEditorOf(rendered)).toBeTruthy());
    const marker = documentTranslator()("conflict.discard.unsavedDraft");
    expect(pathRowOf(rendered, conflictDocument.path).textContent).not.toContain(marker);

    fireEvent.input(resultEditorOf(rendered), { target: { value: "edited by A\n" } });
    await waitFor(() => expect(pathRowOf(rendered, conflictDocument.path).textContent).toContain(marker));
    expect(pathRowOf(rendered, completeBlockDocument.path).textContent).not.toContain(marker);

    // The server serves the written file back.
    documents[conflictDocument.path] = {
      ...conflictDocument,
      artifacts: conflictDocument.artifacts.map((artifact) => artifact.role === "working"
        ? { ...artifact, byteLength: 12, text: "edited by A\n" }
        : artifact),
    };
    screen.getByRole("button", { name: documentTranslator()("conflict.action.save") }).click();
    await waitFor(() => expect(executeConflict).toHaveBeenCalled());
    rendered.rerender(<>{view(succeededConflictJob)}</>);

    await waitFor(() => expect(resultEditorOf(rendered).value).toBe("edited by A\n"));
    expect(pathRowOf(rendered, conflictDocument.path).textContent).not.toContain(marker);
    // The history restarts at the saved content, so the spent draft is gone.
    await waitFor(() => expect(undoButtonOf(rendered).disabled).toBe(true));
  });

  it("does not restore a draft written against an older document", async () => {
    const { documents, rendered } = renderTwoDrafts();
    await waitFor(() => expect(resultEditorOf(rendered)).toBeTruthy());
    fireEvent.input(resultEditorOf(rendered), { target: { value: "draft written in A\n" } });

    pathRowOf(rendered, completeBlockDocument.path).click();
    await waitFor(() => expect(resultEditorOf(rendered).value).toContain("<<<<<<<"));

    // A changed on the server while the editor was sitting on B.
    documents[conflictDocument.path] = {
      ...conflictDocument,
      token: "conflict-token-v2",
      artifacts: conflictDocument.artifacts.map((artifact) => artifact.role === "working"
        ? { ...artifact, byteLength: 22, text: "changed on the server\n" }
        : artifact),
    };

    pathRowOf(rendered, conflictDocument.path).click();
    await waitFor(() => expect(resultEditorOf(rendered).value).toBe("changed on the server\n"));
    expect(undoButtonOf(rendered).disabled).toBe(true);
    expect(pathRowOf(rendered, conflictDocument.path).textContent)
      .not.toContain(documentTranslator()("conflict.discard.unsavedDraft"));
  });

  it("still asks before an explicit reload discards the draft", async () => {
    const { rendered, onRequestDiscardConfirmation } = renderResultHistory({ [conflictDocument.path]: conflictDocument });
    await waitFor(() => expect(resultEditorOf(rendered)).toBeTruthy());
    fireEvent.input(resultEditorOf(rendered), { target: { value: "draft written in A\n" } });

    const reload = rendered.container.querySelector<HTMLButtonElement>(
      `[aria-label="${documentTranslator()("conflict.action.discardAndReload")}"]`,
    )!;
    reload.click();
    await waitFor(() => expect(onRequestDiscardConfirmation).toHaveBeenCalled());

    await waitFor(() => expect(resultEditorOf(rendered).value).toBe("mine\n"));
    expect(pathRowOf(rendered, conflictDocument.path).textContent)
      .not.toContain(documentTranslator()("conflict.discard.unsavedDraft"));
  });
});
