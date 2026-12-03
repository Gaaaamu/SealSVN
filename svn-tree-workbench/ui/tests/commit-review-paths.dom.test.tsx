import { render } from "@testing-library/preact";
import { describe, expect, it, vi } from "vitest";
import { CommitReviewDialog, EXPANDED_EXACT_PATH_LIMIT } from "../src/components/CommitReviewDialog";
import { setDocumentLocale } from "../src/i18n";

function exactPathDisclosure(count: number): HTMLDetailsElement {
  const paths = Array.from({ length: count }, (_, index) => `file-${index}.txt`);
  const view = render(<CommitReviewDialog
    message="Ship it"
    onMessageChange={vi.fn()}
    requiredDependencies={[]}
    taskIntent={{ kind: "commit", paths, message: "Ship it", context: {} }}
    confirmBusy={false}
    confirmationDismissed={false}
    onExecuteConfirmation={vi.fn()}
    onCancelConfirmation={vi.fn()}
    onRetryConfirmation={vi.fn()}
  />);
  const details = [...document.querySelectorAll<HTMLDetailsElement>(".commit-review details")]
    .find((element) => element.querySelector("summary")?.textContent === `路径 · ${count}`);
  if (!details) throw new Error("exact paths disclosure not found");
  const open = details.open;
  view.unmount();
  return { open } as HTMLDetailsElement;
}

describe("commit review exact paths", () => {
  it(`opens a list of up to ${EXPANDED_EXACT_PATH_LIMIT} paths and keeps a longer one collapsed`, () => {
    setDocumentLocale("zh-CN");
    expect(exactPathDisclosure(1).open).toBe(true);
    expect(exactPathDisclosure(EXPANDED_EXACT_PATH_LIMIT).open).toBe(true);
    expect(exactPathDisclosure(EXPANDED_EXACT_PATH_LIMIT + 1).open).toBe(false);
  });
});
