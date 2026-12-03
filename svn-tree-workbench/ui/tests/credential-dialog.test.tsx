import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialDialog } from "../src/components/CredentialDialog";
import { CommitReviewDialog } from "../src/components/CommitReviewDialog";
import { setDocumentLocale } from "../src/i18n";

const containers: HTMLElement[] = [];

afterEach(async () => {
  for (const container of containers.splice(0)) {
    await act(async () => { render(null, container); });
    container.remove();
  }
});

async function renderDialog(props: Partial<Parameters<typeof CredentialDialog>[0]> = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  containers.push(container);
  const onSubmit = props.onSubmit ?? vi.fn(async () => undefined);
  await act(async () => {
    render(
      <CredentialDialog
        initialUsername={props.initialUsername ?? ""}
        {...(props.repositoryRoot ? { repositoryRoot: props.repositoryRoot } : {})}
        {...(props.relocateScope ? { relocateScope: props.relocateScope } : {})}
        onCancel={props.onCancel ?? (() => undefined)}
        onSubmit={onSubmit}
      />,
      container,
    );
  });
  return { container: document.querySelector<HTMLElement>(".credential-dialog")!, onSubmit };
}

function field(container: HTMLElement, label: string): HTMLInputElement {
  const labels = [...container.querySelectorAll("label.form-field")];
  const match = labels.find((node) => node.textContent?.includes(label));
  if (!match) throw new Error(`No field labelled ${label}`);
  return match.querySelector("input")!;
}

describe("credential dialog scope", () => {
  it("opens above a portalled commit review and returns keyboard focus on cancel", async () => {
    setDocumentLocale("en-US");
    const container = document.createElement("div");
    document.body.append(container);
    containers.push(container);
    const cancelReview = vi.fn();
    const cancelCredentials = vi.fn(() => show(false));
    const show = (credentials: boolean) => render(<>
      <CommitReviewDialog
        message="Keep this draft"
        onMessageChange={vi.fn()}
        requiredDependencies={[]}
        taskIntent={{ kind: "commit", paths: ["file.txt"], message: "Keep this draft", context: {} }}
        confirmBusy={false}
        confirmationDismissed={false}
        onExecuteConfirmation={vi.fn()}
        onCancelConfirmation={cancelReview}
        onRetryConfirmation={vi.fn()}
      />
      {credentials ? <CredentialDialog onCancel={cancelCredentials} onSubmit={vi.fn()} /> : null}
    </>, container);
    await act(async () => show(false));
    const review = document.querySelector<HTMLElement>(".commit-review")!;
    const previousFocus = document.activeElement;
    expect(review.contains(previousFocus)).toBe(true);
    await act(async () => show(true));
    const credentials = document.querySelector<HTMLElement>(".credential-dialog")!;
    expect(credentials.parentElement?.parentElement).toBe(document.body);
    expect([...document.querySelectorAll('[role="dialog"]')]).toEqual([review, credentials]);
    expect(document.activeElement).toBe(field(credentials, "Username"));
    await act(async () => {
      field(credentials, "Username").dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.activeElement?.textContent).toBe("Cancel");
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(cancelCredentials).toHaveBeenCalledOnce();
    expect(cancelReview).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(previousFocus);
    expect(document.querySelector(".commit-review")).toBe(review);
  });

  it("states the account, the repository, and how long the credential is kept", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderDialog({
      initialUsername: "alice",
      repositoryRoot: "https://svn.example.com/repo/trunk",
    });

    const scope = container.querySelector('[data-testid="credential-scope"]')!;
    expect(field(container, "Username").value).toBe("alice");
    expect(scope.textContent).not.toContain("Account");
    expect(scope.textContent).toContain("Repository");
    expect(scope.textContent).toContain("https://svn.example.com/repo/trunk");
    // The one promise that must never drift: memory for this session, not a
    // saved password.
    expect(container.querySelector('[data-testid="credential-storage-scope"]')!.textContent)
      .toBe("This session only; password is not saved");
    expect(container.querySelector(".credential-dialog__privacy")).toBeNull();
  });

  it("does not duplicate the account above the username field", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderDialog({ repositoryRoot: "https://svn.example.com/repo" });

    expect(field(container, "Username").value).toBe("");
    expect(container.textContent).not.toContain("the username you enter below");
    await act(async () => {
      field(container, "Username").dispatchEvent(new Event("input", { bubbles: true }));
    });
  });

  it("says the working copy is still being identified when no repository is known yet", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderDialog({ initialUsername: "alice" });

    expect(container.querySelector('[data-testid="credential-scope"]')!.textContent)
      .toContain("the active working copy is still being identified");
  });

  it("distinguishes a Relocate lease from a session lease", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderDialog({
      initialUsername: "alice",
      repositoryRoot: "https://svn.example.com/repo",
      relocateScope: "https://svn.example.com/other",
    });

    expect(container.querySelector("#credential-title")!.textContent)
      .toBe("SVN credentials for this Relocate");
    // The narrower promise is the one shown, because it is the one being made.
    expect(container.querySelector('[data-testid="credential-storage-scope"]')!.textContent)
      .toBe("This Relocate only; password is not saved");
    const scope = container.querySelector('[data-testid="credential-scope"]')!.textContent ?? "";
    expect(scope).toContain("Destination repository");
    expect(scope).toContain("https://svn.example.com/other");
    expect(container.textContent).not.toContain("lease");
  });

  it("keeps the typed username when the submission fails, and never keeps the password", async () => {
    setDocumentLocale("en-US");
    const onSubmit = vi.fn(async () => { throw new Error("SVN authentication failed."); });
    const { container } = await renderDialog({ initialUsername: "alice", onSubmit });

    const username = field(container, "Username");
    const password = field(container, "Password");
    await act(async () => {
      username.value = "alice";
      username.dispatchEvent(new Event("input", { bubbles: true }));
      password.value = "hunter2";
      password.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(onSubmit).toHaveBeenCalledWith("alice", "hunter2");
    // The failure returns to the same task with the username intact, so the user
    // only re-enters the password.
    expect(field(container, "Username").value).toBe("alice");
    expect(field(container, "Password").value).toBe("");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("SVN authentication failed.");
  });

  it("returns to the original task when cancelled", async () => {
    setDocumentLocale("en-US");
    const onCancel = vi.fn();
    const { container } = await renderDialog({ initialUsername: "alice", onCancel });

    const cancel = [...container.querySelectorAll("footer button")]
      .find((node) => node.textContent === "Cancel") as HTMLButtonElement;
    await act(async () => { cancel.click(); });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("renders the scope in the active locale", async () => {
    setDocumentLocale("zh-CN");
    const { container } = await renderDialog({
      initialUsername: "alice",
      repositoryRoot: "https://svn.example.com/repo",
    });

    const scope = container.querySelector('[data-testid="credential-scope"]')!.textContent ?? "";
    expect(field(container, "用户名").value).toBe("alice");
    expect(scope).toContain("仓库");
    expect(container.querySelector('[data-testid="credential-storage-scope"]')!.textContent)
      .toBe("仅本次会话，不保存密码");
    setDocumentLocale("en-US");
  });
});
