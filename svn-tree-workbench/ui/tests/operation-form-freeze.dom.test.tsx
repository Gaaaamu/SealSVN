import { screen } from "@testing-library/preact";
import { render } from "preact";
import { describe, expect, it, vi } from "vitest";
import { OperationFormDialog, type OperationDraft } from "../src/components/OperationDialogs";
import { renderWorkbench } from "./render-workbench";

function renderForm(draft: OperationDraft, rerenderDraft?: OperationDraft) {
  const result = renderWorkbench(() => <OperationFormDialog
    draft={draft}
    basePath="D:\\fixture"
    busy={false}
    onCancel={vi.fn()}
    onReview={vi.fn()}
  />, { api: {}, session: {} });
  if (rerenderDraft) {
    result.rerender(<><OperationFormDialog
      draft={rerenderDraft}
      basePath="D:\\fixture"
      busy={false}
      onCancel={vi.fn()}
      onReview={vi.fn()}
    /></>);
  }
  return result;
}

// Revert no longer reaches this generic form: replaced its hand-typed
// path entry with the task-specific RevertDialog (see
// ui/tests/revert-dialog.dom.test.tsx). This suite still pins the form's own
// draft-freeze contract for the operations that keep collecting paths here.
describe("OperationFormDialog path draft reset", () => {
  it("keeps the reviewed paths when the same operation kind is re-presented", () => {
    renderForm(
      { kind: "unlock", paths: ["a.txt"] },
      { kind: "unlock", paths: ["b.txt"] },
    );

    // A late draft update for the same kind must not swap the reviewed targets
    // mid-dialog.
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.value).toBe("a.txt");
  });

  it("keeps input typed before the mount effects run", async () => {
    // Without act(), Preact defers effects until after paint, exactly like a
    // real browser; input that lands in that window must survive them.
    const container = document.createElement("div");
    document.body.append(container);
    try {
      render(<OperationFormDialog
        draft={{ kind: "lock", paths: ["a.txt"] }}
        basePath="D:\\fixture"
        busy={false}
        onCancel={vi.fn()}
        onReview={vi.fn()}
      />, container);
      const message = container.querySelectorAll("textarea")[1]!;
      message.value = "Keep this message";
      message.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(message.value).toBe("Keep this message");
    } finally {
      render(null, container);
      container.remove();
    }
  });

  it("resets the paths when the dialog switches to a different operation kind", () => {
    const result = renderForm({ kind: "unlock", paths: ["a.txt"] });
    result.rerender(<><OperationFormDialog
      draft={{ kind: "delete", paths: ["b.txt"] }}
      basePath="D:\\fixture"
      busy={false}
      onCancel={vi.fn()}
      onReview={vi.fn()}
    /></>);

    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.value).toBe("b.txt");
  });
});
