import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api";
import { LocalPathPicker } from "../src/components/LocalPathPicker";
import { setDocumentLocale } from "../src/i18n";
import type { LocalPathListing } from "../src/types";

const containers: HTMLElement[] = [];

afterEach(() => {
  for (const container of containers.splice(0)) container.remove();
});

const ROOT: LocalPathListing = {
  path: ".",
  incomplete: false,
  skipped: [{ name: ".svn", reason: "administration" }],
  entries: [
    { path: "src", name: "src", kind: "directory", isDirectory: true, isLink: false, versioned: true, changed: false },
    { path: "readme.md", name: "readme.md", kind: "file", isDirectory: false, isLink: false, size: 1536, versioned: true, changed: false },
    { path: "notes.txt", name: "notes.txt", kind: "file", isDirectory: false, isLink: false, size: 12, versioned: false, changed: true },
  ],
};

const SRC: LocalPathListing = {
  path: "src",
  incomplete: false,
  skipped: [],
  entries: [
    { path: "src/clean.ts", name: "clean.ts", kind: "file", isDirectory: false, isLink: false, size: 20, versioned: true, changed: false },
    { path: "src/edited.ts", name: "edited.ts", kind: "file", isDirectory: false, isLink: false, size: 20, versioned: true, changed: true },
    { path: "src/linked", name: "linked", kind: "file", isDirectory: false, isLink: true, versioned: false, changed: true },
  ],
};

function clientFor(listings: Record<string, LocalPathListing>): Partial<ApiClient> {
  return {
    localPaths: (relativePath = ".") => {
      const listing = listings[relativePath];
      return listing
        ? Promise.resolve(listing)
        : Promise.reject(new Error(`The requested directory does not exist: ${relativePath}`));
    },
  };
}

async function renderPicker(
  client: Partial<ApiClient>,
  onSelect = vi.fn(),
): Promise<{ container: HTMLElement; onSelect: ReturnType<typeof vi.fn> }> {
  const container = document.createElement("div");
  document.body.append(container);
  containers.push(container);
  await act(async () => {
    render(
      <LocalPathPicker api={client as ApiClient} purpose="source" onSelect={onSelect} onCancel={() => undefined} />,
      container,
    );
  });
  return { container, onSelect };
}

function row(container: HTMLElement, path: string): HTMLButtonElement | null {
  return container.querySelector(`[data-testid="local-path-picker-row-${path}"]`);
}

describe("scope-bound local path picker", () => {
  it("lets a clean versioned file be chosen without typing its path", async () => {
    setDocumentLocale("en-US");
    const { container, onSelect } = await renderPicker(clientFor({ ".": ROOT, src: SRC }));

    // The root lists a directory and files, and names their SVN state so the
    // user can tell a clean versioned file from an unversioned one.
    expect(container.textContent).toContain("readme.md");
    expect(container.textContent).toContain("Versioned, unchanged");
    expect(container.textContent).toContain("Not under version control");

    await act(async () => { row(container, "src")!.click(); });
    await act(async () => { container.querySelector('[data-testid="local-path-picker-cwd"]')!.textContent; });

    expect(container.querySelector('[data-testid="local-path-picker-cwd"]')!.textContent).toBe("src");
    // `clean.ts` is exactly the case the change list cannot show.
    await act(async () => { row(container, "src/clean.ts")!.click(); });
    expect(container.querySelector('[data-testid="local-path-picker-choice"]')!.textContent).toBe("src/clean.ts");

    await act(async () => {
      (container.querySelector('[data-testid="local-path-picker-confirm"]') as HTMLButtonElement).click();
    });
    expect(onSelect).toHaveBeenCalledWith("src/clean.ts");
  });

  it("will not enter or select a link, and says why", async () => {
    setDocumentLocale("en-US");
    const { container, onSelect } = await renderPicker(clientFor({ ".": ROOT, src: SRC }));
    await act(async () => { row(container, "src")!.click(); });

    const linked = row(container, "src/linked")!;
    expect(linked.disabled).toBe(true);
    expect(linked.textContent).toContain("Link — not browsable");
    await act(async () => { linked.click(); });
    // Nothing was selected, so the confirming action stays unavailable.
    expect(container.querySelector('[data-testid="local-path-picker-choice"]')!.textContent)
      .toBe("No path selected");
    expect((container.querySelector('[data-testid="local-path-picker-confirm"]') as HTMLButtonElement).disabled)
      .toBe(true);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("walks back to the parent directory and stops at the scope root", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderPicker(clientFor({ ".": ROOT, src: SRC }));

    expect((container.querySelector('[data-testid="local-path-picker-up"]') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { row(container, "src")!.click(); });
    expect((container.querySelector('[data-testid="local-path-picker-up"]') as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      (container.querySelector('[data-testid="local-path-picker-up"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="local-path-picker-cwd"]')!.textContent).toBe(".");
  });

  it("names a directory it cannot read instead of showing an empty list", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderPicker(clientFor({ ".": ROOT }));

    // `src` is absent from the fixture's listings, so the request fails.
    await act(async () => { row(container, "src")!.click(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("does not exist");
  });

  it("reports entries it had to leave out rather than implying completeness", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderPicker(clientFor({
      ".": { ...ROOT, incomplete: true, skipped: [{ name: "locked.bin", reason: "unreadable" }] },
    }));

    expect(container.querySelector('[role="alert"]')?.textContent).toContain("locked.bin");
  });

  it("renders in the active locale", async () => {
    setDocumentLocale("zh-CN");
    const { container } = await renderPicker(clientFor({ ".": ROOT }));

    expect(container.textContent).toContain("选择要移动或重命名的路径");
    expect(container.textContent).toContain("使用此路径");
    setDocumentLocale("en-US");
  });
});
