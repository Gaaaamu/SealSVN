import { screen, waitFor } from "@testing-library/preact";
import { describe, expect, it, vi } from "vitest";
import { OperationFormDialog, type OperationDraft } from "../src/components/OperationDialogs";
import { renderWorkbench } from "./render-workbench";

function form(draft: OperationDraft) {
  return <OperationFormDialog
    draft={draft}
    basePath="D:\\fixture"
    busy={false}
    onCancel={vi.fn()}
    onReview={vi.fn()}
  />;
}

function renderRenameForm(draft: OperationDraft) {
  return renderWorkbench(() => form(draft), { api: {}, session: {} });
}

function sourceInput(): HTMLInputElement {
  return screen.getByPlaceholderText("relative/path/to/file.ext") as HTMLInputElement;
}

function newNameInput(): HTMLInputElement {
  return screen.getByPlaceholderText("renamed-file.ext") as HTMLInputElement;
}

// UX-12: a rename that already knows its source must not ask for the whole
// name again. The field opens with the current name, and the first focus
// replaces only the stem so the extension stays visible.
describe("OperationFormDialog rename target", () => {
  it("prefills the current name and selects its stem", async () => {
    renderRenameForm({ kind: "rename", paths: ["Src/report.final.txt"] });

    expect(sourceInput().value).toBe("Src/report.final.txt");
    const field = newNameInput();
    expect(field.value).toBe("report.final.txt");

    // The dialog opens on the name field with "report.final" selected.
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, "report.final".length]);
  });

  it("selects an extensionless name whole", async () => {
    renderRenameForm({ kind: "rename", paths: ["Src/moduledir"] });

    const field = newNameInput();
    expect(field.value).toBe("moduledir");
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, "moduledir".length]);
  });

  it("keeps an empty name when the draft carries no source", () => {
    renderRenameForm({ kind: "rename" });

    expect(sourceInput().value).toBe("");
    expect(newNameInput().value).toBe("");
  });

  it("prefills again when the same form switches back to rename", async () => {
    const result = renderRenameForm({ kind: "rename", paths: ["Src/a.txt"] });
    expect(newNameInput().value).toBe("a.txt");

    result.rerender(<>{form({ kind: "delete", paths: ["Src/a.txt"] })}</>);
    result.rerender(<>{form({ kind: "rename", paths: ["Src/report.final.txt"] })}</>);

    const field = newNameInput();
    expect(field.value).toBe("report.final.txt");
    field.focus();
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, "report.final".length]);
  });
});
