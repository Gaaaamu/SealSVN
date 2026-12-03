import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { launchElectronPageHost } from "./electron-page-host.mjs";
import { createIsolatedSvnBenchmarkFixture } from "./release-benchmark-fixtures.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), "..");
const failureDirectory = path.join(root, ".qa", "e2e");
const execFileAsync = promisify(execFile);

async function runSvn(args, cwd) {
  await execFileAsync("svn", args, { cwd, shell: false, windowsHide: true, encoding: "utf8" });
}

async function createIncomingChange(fixture) {
  const writer = path.join(fixture.root, "remote-writer");
  const repositoryUrl = pathToFileURL(fixture.primaryRepository).href;
  await runSvn(["checkout", `${repositoryUrl}/trunk`, writer, "--non-interactive"]);
  const incomingPath = path.join(writer, "src", "ordinary-002.txt");
  const conflictedPath = path.join(writer, "src", "ordinary-003.txt");
  await writeFile(incomingPath, "browser e2e incoming change\n", "utf8");
  await writeFile(conflictedPath, "browser e2e incoming conflict side\n", "utf8");
  await runSvn(["commit", writer, "-m", "Create browser E2E incoming change", "--non-interactive"]);
  return { incomingPath: "src/ordinary-002.txt", conflictedPath: "src/ordinary-003.txt" };
}

async function createExternalIncomingChange(fixture) {
  const writer = path.join(fixture.root, "external-remote-writer");
  const repositoryUrl = pathToFileURL(fixture.externalRepository).href;
  await runSvn(["checkout", `${repositoryUrl}/trunk`, writer, "--non-interactive"]);
  const incomingPath = path.join(writer, "external-0.txt");
  await writeFile(incomingPath, "browser e2e external incoming change\n", "utf8");
  await runSvn(["commit", writer, "-m", "Create browser E2E external incoming change", "--non-interactive"]);
  return { incomingPath: "external-0/external-0.txt" };
}

async function createBinaryConflict(fixture) {
  const relativePath = "src/conflict-fixture.uasset";
  const writer = path.join(fixture.root, "remote-writer");
  const remotePath = path.join(writer, relativePath);
  const incoming = Buffer.from([0, 11, 22, 33, 255]);
  await writeFile(remotePath, Buffer.from([0, 1, 2, 3, 255]));
  await runSvn(["add", relativePath, "--non-interactive"], writer);
  await runSvn(["propset", "svn:mime-type", "application/octet-stream", relativePath, "--non-interactive"], writer);
  await runSvn(["commit", relativePath, "-m", "Seed binary conflict fixture", "--non-interactive"], writer);
  await runSvn(["update", relativePath, "--non-interactive"], fixture.workingCopy);
  await writeFile(path.join(fixture.workingCopy, relativePath), Buffer.from([0, 44, 55, 66, 255]));
  await writeFile(remotePath, incoming);
  await runSvn(["commit", relativePath, "-m", "Create binary incoming conflict", "--non-interactive"], writer);
  return { path: relativePath, incoming };
}

function waitForWorkbenchUrl(child) {
  return new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("Standalone service did not publish a workbench URL.")), 15_000);
    const finish = (error, url) => {
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(url);
    };
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => finish(new Error(`Standalone service exited before ready (code ${code ?? "unknown"}). ${output}`)));
    child.stdout?.on("data", (chunk) => {
      output += Buffer.from(chunk).toString("utf8");
      const match = /WORKBENCH_URL=(http:\/\/127\.0\.0\.1:\d+\/#token=[^\s]+)/u.exec(output);
      if (match?.[1]) finish(undefined, match[1]);
    });
    child.stderr?.on("data", (chunk) => {
      output += Buffer.from(chunk).toString("utf8").slice(0, 4_096);
    });
  });
}

async function stop(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
}

async function waitForSession(url) {
  const parsed = new URL(url);
  const token = parsed.hash.slice("#token=".length);
  const sessionUrl = new URL("/api/session", parsed.origin);
  let lastError;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const response = await fetch(sessionUrl, { headers: { Authorization: `Bearer ${token}` } });
      if (response.ok) return;
      lastError = new Error(`Session readiness request returned ${response.status}.`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Standalone service did not accept its published session: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

export async function runWorkflowE2e() {
  const fixture = await createIsolatedSvnBenchmarkFixture({ svn: "svn", svnadmin: "svnadmin" });
  const stateDirectory = path.join(fixture.root, "workbench-state");
  let service;
  let app;
  let context;
  let page;
  const consoleErrors = [];
  const failedRequests = [];
  let expectedLockRejection = false;
  try {
    await mkdir(stateDirectory, { recursive: true });
    // Keep this broad workflow deterministic; locale-switching behavior has its
    // own DOM contract, while this test exercises the complete SVN flow.
    await writeFile(path.join(stateDirectory, "ui-preferences.locale.json"), '"en-US"\n', "utf8");
    const changedFile = path.join(fixture.workingCopy, "src", "ordinary-000.txt");
    const cancelledFile = path.join(fixture.workingCopy, "src", "ordinary-001.txt");
    const conflictedFile = path.join(fixture.workingCopy, "src", "ordinary-003.txt");
    await writeFile(changedFile, "browser e2e local modification\n", "utf8");
    await writeFile(cancelledFile, "browser e2e cancelled preview\n", "utf8");
    await writeFile(conflictedFile, "browser e2e local conflict side\n", "utf8");
    const incoming = await createIncomingChange(fixture);
    const lockWriter = path.join(fixture.root, "remote-writer");
    await runSvn(["lock", "src/ordinary-000.txt", "--username", "qa_lock_owner", "-m", "Editing asset", "--non-interactive"], lockWriter);
    const externalIncoming = await createExternalIncomingChange(fixture);
    service = spawn(process.execPath, [path.join(root, "server", "dist", "standalone.mjs"), "--standalone", fixture.workingCopy], {
      cwd: root,
      env: {
        ...process.env,
        SVN_TREE_WORKBENCH_STATE_DIR: stateDirectory,
      },
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const url = await waitForWorkbenchUrl(service);
    await waitForSession(url);
    app = await launchElectronPageHost(fixture.root);
    context = app.context;
    await context.tracing.start({ screenshots: true, snapshots: true });
    const newPage = (viewport = { width: 1480, height: 960 }) => app.newPage(viewport);
    page = await newPage();
    page.on("console", (message) => {
      if (expectedLockRejection && message.text().includes("409 (Conflict)")) return;
      if (message.type() === "error" && consoleErrors.length < 10) consoleErrors.push(message.text());
    });
    page.on("requestfailed", (request) => {
      if (failedRequests.length < 10) failedRequests.push(`${request.method()} ${request.url()} ${request.failure()?.errorText ?? "failed"}`);
    });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.getByText("ordinary-000.txt", { exact: false }).waitFor({ timeout: 15_000 });
    await page.locator(".changes-area--rest .tree-row__lock").filter({ hasText: "qa_lock_owner" }).waitFor();
    const ownerVisible = await page.locator(".changes-area--rest .tree-row__lock-owner").evaluate((label) => {
      const text = document.createRange();
      text.selectNodeContents(label);
      const glyphs = text.getBoundingClientRect();
      const box = label.getBoundingClientRect();
      return label.textContent === "qa_lock_owner" && label.scrollWidth <= label.clientWidth && glyphs.top >= box.top && glyphs.bottom <= box.bottom;
    });
    if (!ownerVisible) throw new Error("Repository lock owner text is clipped");
    await page.getByRole("button", { name: "Locked, 1 change(s)", exact: true }).waitFor();
    await page.getByRole("button", { name: "Hide all change states", exact: true }).click();
    await page.getByRole("button", { name: "Locked, 1 change(s)", exact: true }).click();
    await page.locator(".changes-area--rest").getByRole("button", { name: "ordinary-000.txt", exact: true }).waitFor();
    if (await page.locator(".changes-area--rest").getByRole("button", { name: "ordinary-001.txt", exact: true }).count()) throw new Error("Locked filter included an unlocked modified file");
    await page.getByRole("button", { name: "Show all change states", exact: true }).click();
    await page.locator(".changes-area--rest").getByRole("button", { name: "ordinary-000.txt", exact: true }).click();
    await page.getByRole("button", { name: "Repository", exact: true }).click();
    await page.getByRole("menuitem", { name: "Lock Files…", exact: true }).click();
    const lockDialog = page.locator(".operation-form");
    await lockDialog.getByPlaceholder("Why this file needs an exclusive lock").fill("Keep this message");
    expectedLockRejection = true;
    const rejectedLock = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/operation/preview");
    await lockDialog.getByRole("button", { name: "Review exact operation" }).click();
    if ((await rejectedLock).status() !== 409) throw new Error("Expected the real repository lock to reject preview");
    await lockDialog.getByRole("alert").filter({ hasText: "qa_lock_owner" }).waitFor();
    expectedLockRejection = false;
    if (await lockDialog.getByPlaceholder("Why this file needs an exclusive lock").inputValue() !== "Keep this message") throw new Error("Failed preview discarded lock message");
    if (await page.locator(".global-feedback,.toast").count()) throw new Error("Lock preview escaped its task");
    await mkdir(failureDirectory, { recursive: true });
    await page.screenshot({ path: path.join(failureDirectory, "lock-preview-owner.png") });
    await lockDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await runSvn(["unlock", "src/ordinary-000.txt", "--username", "qa_lock_owner", "--non-interactive"], lockWriter);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page.locator(".changes-area--rest .tree-row__lock").filter({ hasText: "qa_lock_owner" }).waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Locked, 0 change(s)", exact: true }).waitFor();
    const restMode = page.locator(".changes-area--rest").getByRole("button", { name: "Flat View", exact: true });
    const stagedMode = page.locator(".changes-area--staged").getByRole("button", { name: "Flat View", exact: true });
    if (await restMode.getAttribute("aria-pressed") !== "false" || await stagedMode.getAttribute("aria-pressed") !== "true") throw new Error("Incorrect staging view defaults");
    await restMode.click();
    if (await stagedMode.getAttribute("aria-pressed") !== "true") throw new Error("Upper mode changed the lower mode");
    await stagedMode.click();
    if (await restMode.getAttribute("aria-pressed") !== "true") throw new Error("Lower mode changed the upper mode");
    await restMode.click();
    await stagedMode.click();
    const draftUrl = new URL(url);
    const draftHeaders = { Authorization: `Bearer ${decodeURIComponent(draftUrl.hash.slice("#token=".length))}`, Origin: draftUrl.origin, "Content-Type": "application/json" };
    const readDraft = async () => {
      const response = await fetch(`${draftUrl.origin}/api/commit-list`, { headers: draftHeaders });
      if (!response.ok) throw new Error("Could not read shared draft");
      return response.json();
    };
    const writeMessage = async (message) => {
      const draft = await readDraft();
      const response = await fetch(`${draftUrl.origin}/api/commit-list/message`, { method: "POST", headers: draftHeaders, body: JSON.stringify({ expectedRevision: draft.revision, message }) });
      const saved = await response.json();
      if (!response.ok || saved.conflict) throw new Error(`Could not write shared draft (${response.status}): ${JSON.stringify(saved)}`);
    };
    await writeMessage("Message prepared through shared API");
    await page.waitForFunction(() => document.querySelector(".commit-composer textarea")?.value === "Message prepared through shared API");
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = (input, init) => {
        if (String(input).endsWith("/api/commit-list/message")) {
          window.fetch = original;
          return new Promise((resolve, reject) => {
            window.releaseDraftWrite = () => { delete window.releaseDraftWrite; original(input, init).then(resolve, reject); };
          });
        }
        return original(input, init);
      };
    });
    await page.getByRole("textbox", { name: "Commit Message" }).fill("Local message survives conflict");
    await page.waitForFunction(() => typeof window.releaseDraftWrite === "function");
    await writeMessage("Concurrent Agent message");
    await page.evaluate(() => window.releaseDraftWrite());
    await page.getByText("The shared draft changed. Your input is preserved.", { exact: true }).waitFor();
    if (await page.getByRole("textbox", { name: "Commit Message" }).inputValue() !== "Local message survives conflict") throw new Error("Conflict discarded local input");
    if ((await readDraft()).message !== "Concurrent Agent message") throw new Error("Stale browser write replaced the shared message");
    await mkdir(failureDirectory, { recursive: true });
    await page.screenshot({ path: path.join(failureDirectory, "shared-draft-conflict.png") });
    // A new browser context has no sessionStorage from the original editor.
    // The private recovery copy must survive independently of that origin.
    const recoveredPage = await newPage({ width: 1440, height: 900 });
    try {
      await recoveredPage.goto(url);
      await recoveredPage.getByText("Unsynced message copies (1)", { exact: true }).click();
      await recoveredPage.locator(".commit-draft-status details details summary").click();
      await recoveredPage.getByRole("button", { name: "Review this message", exact: true }).click();
      await recoveredPage.getByText("Recovered input. Compare it with the shared message before saving.", { exact: true }).waitFor();
      if ((await readDraft()).message !== "Concurrent Agent message") throw new Error("Recovery silently replaced another editor's shared message");
      await recoveredPage.screenshot({ path: path.join(failureDirectory, "recovered-commit-message.png") });
      await recoveredPage.setViewportSize({ width: 960, height: 640 });
      await recoveredPage.screenshot({ path: path.join(failureDirectory, "recovered-commit-message-compact.png") });
      await recoveredPage.getByRole("button", { name: "Revision Log", exact: true }).click();
      const protectedAcrossViews = await recoveredPage.evaluate(() => {
        const event = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      });
      if (!protectedAcrossViews) throw new Error("Unsynced message lost its close protection outside Local Changes");
      await recoveredPage.getByRole("button", { name: /^Local Changes/ }).click();
      await recoveredPage.getByRole("button", { name: "Save my message", exact: true }).click();
      await recoveredPage.locator(".commit-draft-status").waitFor({ state: "detached" });
    } finally { await recoveredPage.close(); }
    await page.getByRole("button", { name: "Use shared message", exact: true }).click();
    await page.locator(".commit-draft-status").waitFor({ state: "detached" });
    if ((await readDraft()).message !== "Local message survives conflict") throw new Error("Explicit conflict resolution did not save");
    const matchingDraft = await readDraft();
    const seeded = await fetch(`${draftUrl.origin}/api/commit-list/message-buffers`, {
      method: "POST", headers: draftHeaders,
      body: JSON.stringify({ mode: "save", editorId: "matching-revision-editor-0001", revision: 1, baseRevision: matchingDraft.revision, message: "Recovered same revision" }),
    });
    if (!seeded.ok) throw new Error("Could not prepare same-revision recovery fixture");
    const matchingPage = await newPage();
    try {
      await matchingPage.goto(url);
      await matchingPage.getByText("Unsynced message copies (1)", { exact: true }).click();
      await matchingPage.locator(".commit-draft-status details details summary").click();
      await matchingPage.getByRole("button", { name: "Review this message", exact: true }).click();
      await matchingPage.getByRole("button", { name: "Revision Log", exact: true }).click();
      await matchingPage.getByRole("button", { name: /^Local Changes/ }).click();
      await matchingPage.getByText("Recovered input. Compare it with the shared message before saving.", { exact: true }).waitFor();
      await matchingPage.reload();
      await matchingPage.getByText("Recovered input. Compare it with the shared message before saving.", { exact: true }).waitFor();
      if ((await readDraft()).message !== matchingDraft.message) throw new Error("Remount or reload silently saved a same-revision recovery copy");
      await matchingPage.getByRole("button", { name: "Save my message", exact: true }).click();
      await matchingPage.getByRole("button", { name: "Save my message", exact: true }).waitFor({ state: "detached" });
      if ((await readDraft()).message !== "Recovered same revision") throw new Error("Same-revision recovery did not save after explicit review");
    } finally { await matchingPage.close(); }
    if (process.argv.includes("--draft-recovery-only")) return { fixture: "isolated", draftRecovery: true };
    // Both staging gears share an overlay, never a child of a clipping list.
    await mkdir(failureDirectory, { recursive: true });
    const checkGearMenus = async (suffix) => {
      for (const area of ["rest", "staged"]) {
        const gear = page.locator(`.changes-area--${area} .action-menu__trigger`);
        const before = await gear.boundingBox();
        const scrollBefore = await gear.evaluate((element) => {
          const result = [];
          for (let parent = element.parentElement; parent; parent = parent.parentElement) result.push([parent.scrollLeft, parent.scrollTop]);
          return result;
        });
        await gear.click();
        const menu = page.getByRole("menu", { name: "SVN Actions" });
        await menu.waitFor();
        await page.waitForTimeout(100);
        const failures = await menu.evaluate((menu, { area, before, scrollBefore }) => {
          const trigger = document.querySelector(`.changes-area--${area} .action-menu__trigger`);
          const rect = trigger.getBoundingClientRect();
          const bounds = menu.getBoundingClientRect();
          const errors = [];
          if (!menu.contains(document.activeElement)) errors.push("Opening the menu failed to focus its enabled action");
          if (Math.abs(rect.top - before.y) > 1) errors.push("Opening the menu scrolled its trigger");
          let index = 0;
          for (let parent = trigger.parentElement; parent; parent = parent.parentElement) {
            const old = scrollBefore[index++];
            if (parent.scrollLeft !== old[0] || parent.scrollTop !== old[1]) errors.push("Menu focus scrolled an ancestor");
          }
          if (Math.abs(bounds.top - rect.bottom - 3) > 2 && Math.abs(rect.top - bounds.bottom - 3) > 2) errors.push("Menu detached from its trigger");
          if (bounds.left < 0 || bounds.top < 0 || bounds.right > innerWidth || bounds.bottom > innerHeight) errors.push("Menu outside viewport");
          for (const item of menu.querySelectorAll('[role="menuitem"]')) {
            item.scrollIntoView({ block: "nearest" });
            const box = item.getBoundingClientRect();
            const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            if (!hit || !item.contains(hit)) errors.push("Clipped menu item: " + item.textContent);
          }
          menu.scrollTop = 0;
          return errors;
        }, { area, before, scrollBefore });
        await page.screenshot({ path: path.join(failureDirectory, `action-menu-${area}-${suffix}.png`) });
        if (failures.length) throw new Error(`${area}: ${failures.join("; ")}`);
        await menu.press("Escape");
        if (!await gear.evaluate((element) => document.activeElement === element)) throw new Error("Menu did not restore trigger focus");
      }
    };
    for (const trigger of await page.locator(".app-menubar .action-menu__trigger, .app-toolbar__automation .action-menu__trigger").all()) {
      await trigger.click();
      const popup = page.locator(".action-menu__popover");
      await popup.waitFor();
      const visible = await popup.evaluate((menu) => {
        const rect = menu.getBoundingClientRect();
        return menu.parentElement === document.body && rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
      });
      if (!visible) throw new Error("Application dropdown escaped its viewport");
      await popup.press("Tab");
      await popup.waitFor({ state: "detached" });
    }
    await checkGearMenus("empty");
    await page.locator(".changes-area--staged .action-menu__trigger").click();
    await page.getByRole("textbox", { name: "Commit Message" }).click();
    await page.locator(".action-menu__popover").waitFor({ state: "detached" });
    await page.setViewportSize({ width: 1000, height: 600 });
    await checkGearMenus("short-window");
    await page.setViewportSize({ width: 1480, height: 960 });
    // Wide layouts keep two header rows and place frequent actions near the names.
    const densityErrors = await page.locator(".changes-task-panel").evaluate((panel) => {
      const errors = [];
      const bounds = panel.getBoundingClientRect();
      if (Math.abs(bounds.bottom - panel.parentElement.getBoundingClientRect().bottom) > 1) errors.push("Changes panel leaves unused space below the composer");
      const firstTree = panel.querySelector(".virtual-tree").getBoundingClientRect();
      if (firstTree.top - bounds.top > 81) errors.push("More than two desktop header rows");
      for (const area of panel.querySelectorAll(".changes-area")) {
        const heading = area.querySelector(".changes-area__heading").getBoundingClientRect();
        const actions = area.querySelector(".changes-area__actions").getBoundingClientRect();
        if (actions.left - heading.right > 12 || Math.abs(actions.top - heading.top) > 8) errors.push("Area action is detached from its heading");
      }
      const input = panel.querySelector("textarea").getBoundingClientRect();
      const action = panel.querySelector("[data-commit-review]").getBoundingClientRect();
      if (Math.abs(action.left - input.left) > 1 || action.top < input.bottom || action.top - input.bottom > 12) errors.push("Review action is not next to the message on the left");
      return errors;
    });
    if (densityErrors.length) throw new Error(densityErrors.join("; "));
    await page.getByRole("button", { name: "ordinary-000.txt", exact: true }).click();
    await page.getByRole("button", { name: "ordinary-001.txt", exact: true }).hover();
    const selectedBox = await page.locator(".tree-row--active").boundingBox();
    const hoveredScreenshot = await page.screenshot({ path: path.join(failureDirectory, "density-row-hover.png") });
    // Inspect actual painted pixels, including the edge next to the hovered row.
    const borderVisible = await page.evaluate(async ({ png, bounds }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const x = Math.round(bounds.x + bounds.width * 0.65);
      const top = [...context.getImageData(x, Math.round(bounds.y), 1, 1).data];
      const bottom = [...context.getImageData(x, Math.round(bounds.y + bounds.height) - 1, 1, 1).data];
      context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--color-accent").trim();
      context.fillRect(0, 0, 1, 1);
      const accent = [...context.getImageData(0, 0, 1, 1).data];
      return JSON.stringify(top) === JSON.stringify(accent) && JSON.stringify(bottom) === JSON.stringify(accent);
    }, { png: hoveredScreenshot.toString("base64"), bounds: selectedBox });
    if (!borderVisible) throw new Error("Neighbor hover obscured the active row border");
    const filter = page.getByPlaceholder("Filter files or status");
    await filter.fill("ordinary");
    const singleFocus = await filter.evaluate((input) => {
      const style = getComputedStyle(input);
      return style.boxShadow === "none" && style.outlineStyle === "none" && getComputedStyle(input.closest(".toolbar-search")).borderTopColor === getComputedStyle(document.querySelector(".tree-row--active")).boxShadow.match(/rgba?\([^)]+\)/)?.[0];
    });
    if (!singleFocus) throw new Error("Search field paints duplicate focus rings");
    await page.screenshot({ path: path.join(failureDirectory, "density-search-focus.png") });
    await filter.press("Tab");
    if (!await page.getByRole("button", { name: "Clear filter", exact: true }).evaluate((button) => document.activeElement === button && getComputedStyle(button).boxShadow !== "none")) throw new Error("Clear button lost keyboard focus indication");
    await page.getByRole("button", { name: "Clear filter", exact: true }).click();
    await page.locator(".changes-area--rest").getByRole("button", { name: "SVN Actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Revert selected changes…", exact: true }).click();
    const revertDialog = page.getByRole("dialog", { name: "Revert 1 change?" });
    await revertDialog.getByRole("button", { name: "Discard 1 local change", exact: true }).waitFor();
    await revertDialog.locator(".revert-row").waitFor();
    const revertErrors = await revertDialog.evaluate((dialog) => {
      const errors = [];
      if (dialog.querySelector(".local-approval-notice, .revert-group__hint, .revert-dialog__technical, .revert-dialog__recovery")) errors.push("Routine Revert explanation returned");
      if (dialog.getBoundingClientRect().height > 240) errors.push("Single-file Revert is too tall");
      return errors;
    });
    if (revertErrors.length) throw new Error(revertErrors.join("; "));
    await page.screenshot({ path: path.join(failureDirectory, "concise-revert-browser.png") });
    await revertDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    // Checking selects rows; the move button edits the draft, then review opens a dialog.
    await page.getByRole("checkbox", { name: /ordinary-000\.txt/u }).check();
    await page.getByRole("button", { name: "Move to this commit (1)" }).click();
    await page.getByRole("textbox", { name: "Commit Message" }).fill("Browser E2E successful commit");
    await page.locator('.changes-area--staged .tree-row').filter({ hasText: "ordinary-000.txt" }).click({ button: "right" });
    const rowMenu = page.getByRole("menu", { name: "SVN Actions" });
    await rowMenu.waitFor();
    if (!await rowMenu.evaluate((element) => element.parentElement === document.body)) throw new Error("Row menu is inside a clipping area");
    await page.setViewportSize({ width: 1400, height: 900 });
    await rowMenu.waitFor({ state: "detached" });
    await page.setViewportSize({ width: 1480, height: 960 });
    await mkdir(failureDirectory, { recursive: true });
    const messageInput = page.getByRole("textbox", { name: "Commit Message" });
    await messageInput.fill("Browser E2E successful commit\nSecond line\nThird line\nFourth line\nFifth line");
    if (!await messageInput.evaluate((input) => getComputedStyle(input).boxShadow === "none" && getComputedStyle(input).borderTopColor === "rgb(77, 163, 247)")) throw new Error("Message input paints duplicate focus rings");
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.screenshot({ path: path.join(failureDirectory, "density-wide-staging.png") });
    await page.setViewportSize({ width: 1480, height: 960 });
    for (const width of [400, 520, 700]) {
      await page.locator(".changes-stack").evaluate((element, value) => { element.style.flex = `0 0 ${value}px`; }, width);
      await page.getByRole("button", { name: "Show Diff", exact: true }).click();
      await page.waitForTimeout(50);
      const failures = await page.locator(".changes-stack").evaluate((element) => {
        const errors = [];
        for (const area of element.querySelectorAll(".changes-area")) {
          const bounds = area.getBoundingClientRect();
          for (const button of area.querySelectorAll(".changes-area__header button")) {
            const rect = button.getBoundingClientRect();
            if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || rect.bottom > bounds.bottom + 1) errors.push("Clipped area action: " + button.textContent);
          }
        }
        for (const control of element.querySelectorAll(".changes-toolbar button, .changes-toolbar input, .commit-composer button")) {
          const rect = control.getBoundingClientRect();
          const bounds = element.getBoundingClientRect();
          if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || rect.bottom > bounds.bottom + 1) errors.push("Clipped toolbar or composer control: " + control.textContent);
        }
        const input = element.querySelector("textarea");
        const style = getComputedStyle(input);
        const usable = input.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
        if (usable < 5 * parseFloat(style.lineHeight) - 1) errors.push("Fewer than five visible message lines");
        return errors;
      });
      if (failures.length) throw new Error(`Task geometry at ${width}px: ${failures.join("; ")}`);
      await checkGearMenus(`diff-${width}`);
      if (width === 400) await page.screenshot({ path: path.join(failureDirectory, "feedback-changes-400.png") });
      await page.getByRole("button", { name: "Hide Diff", exact: true }).click();
    }
    await page.locator(".changes-stack").evaluate((element) => { element.style.flex = ""; });
    await page.getByRole("button", { name: "Show Diff", exact: true }).click();
    const backgroundBefore = await page.locator(".changes-areas").boundingBox();
    // Inject one failed precheck through the real API client. Cancelling must
    // close the task even though no successful preview ever existed.
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = (input, init) => {
        if (String(input).endsWith("/api/commit/preview")) {
          window.fetch = original;
          return Promise.reject(new Error("Temporary commit check unavailable"));
        }
        return original(input, init);
      };
    });
    await page.getByRole("button", { name: "Review commit (1)" }).click();
    await page.locator(".commit-review [role=alert]").waitFor();
    await page.screenshot({ path: path.join(failureDirectory, "task-first-preview-failure.png") });
    await page.getByRole("dialog", { name: "Confirm SVN Commit" }).getByRole("button", { name: "Cancel" }).click();
    if (await page.locator(".commit-review").count()) throw new Error("First failure cancel did not restore staging areas");
    if (!(await messageInput.inputValue()).startsWith("Browser E2E successful commit")) throw new Error("Cancel discarded the message");
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = (input, init) => {
        if (String(input).endsWith("/api/commit/preview")) {
          window.fetch = original;
          return Promise.resolve(new Response(JSON.stringify({ error: "Authentication required", code: "SVN_AUTH_REQUIRED" }), { status: 401, headers: { "Content-Type": "application/json" } }));
        }
        return original(input, init);
      };
    });
    await page.getByRole("button", { name: "Review commit (1)" }).click();
    const credentials = page.getByRole("dialog", { name: "SVN credentials required" });
    const username = credentials.getByRole("textbox", { name: "Username" });
    await username.waitFor();
    await page.waitForFunction(() => document.activeElement === document.querySelector('.credential-dialog input'));
    if (!await username.evaluate((input) => {
      const rect = input.getBoundingClientRect();
      return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === input;
    })) throw new Error("Commit review covered the credential input");
    await page.screenshot({ path: path.join(failureDirectory, "compact-review-credentials.png") });
    await username.press("Escape");
    await credentials.waitFor({ state: "detached" });
    if (await page.locator(".commit-review").count()) throw new Error("Credential cancellation left review open");
    await page.getByRole("button", { name: "Review commit (1)" }).click();
    const commitReview = page.getByRole("dialog", { name: "Confirm SVN Commit" });
    await commitReview.getByRole("button", { name: "Commit these 1 item(s)" }).waitFor();
    const editing = await messageInput.evaluate((input) => {
      const before = input.getBoundingClientRect();
      window.__reviewInput = input;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.value += " 中文说明";
      input.setSelectionRange(input.value.length, input.value.length);
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "中文说明", isComposing: true }));
      return { top: before.top, height: before.height, caret: input.selectionStart };
    });
    await commitReview.getByText("Contents changed. Check again.").waitFor();
    const stability = await messageInput.evaluate((input, editing) => {
      const rect = input.getBoundingClientRect();
      const observed = {
        sameNode: input === window.__reviewInput,
        focused: document.activeElement === input,
        caret: input.selectionStart,
        expectedCaret: editing.caret,
        topDelta: rect.top - editing.top,
        heightDelta: rect.height - editing.height,
      };
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文说明" }));
      delete window.__reviewInput;
      return observed;
    }, editing);
    if (!stability.sameNode || !stability.focused || stability.caret !== stability.expectedCaret
      || Math.abs(stability.topDelta) >= 1 || Math.abs(stability.heightDelta) >= 1) {
      throw new Error(`Editing disturbed the review input, caret or layout: ${JSON.stringify(stability)}`);
    }
    if (await commitReview.getByRole("button", { name: "Commit these 1 item(s)" }).count()) throw new Error("Expired approval remained executable");
    await page.screenshot({ path: path.join(failureDirectory, "task-edit-needs-recheck.png") });
    await commitReview.getByRole("button", { name: "Re-check" }).click();
    await commitReview.getByRole("button", { name: "Commit these 1 item(s)" }).waitFor();
    // Up to EXPANDED_EXACT_PATH_LIMIT exact paths are listed open by default.
    await commitReview.getByText("src/ordinary-000.txt", { exact: true }).waitFor({ timeout: 15_000 });
    const reviewGeometry = await commitReview.evaluate((element) => {
      const input = element.querySelector("textarea");
      const footer = element.querySelector("footer");
      const bounds = element.getBoundingClientRect();
      return { fits: input.getBoundingClientRect().top >= bounds.top && footer.getBoundingClientRect().bottom <= bounds.bottom + 1, outerScroll: element.scrollHeight > element.clientHeight + 1, compact: bounds.width <= 620 && bounds.height < 500, portal: element.parentElement.parentElement === document.body };
    });
    if (!reviewGeometry.fits || reviewGeometry.outerScroll || !reviewGeometry.compact || !reviewGeometry.portal) throw new Error("Commit review clips its input or fixed footer.");
    await page.screenshot({ path: path.join(failureDirectory, "feedback-commit-review.png") });
    if (JSON.stringify(await page.locator(".changes-areas").boundingBox()) !== JSON.stringify(backgroundBefore)) throw new Error("Review shifted the staging areas");
    await page.setViewportSize({ width: 1000, height: 600 });
    const compactFits = await commitReview.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const footer = element.querySelector("footer").getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight && footer.bottom <= box.bottom && element.scrollHeight <= element.clientHeight + 1;
    });
    if (!compactFits) throw new Error("Review footer escaped the compact viewport");
    await page.screenshot({ path: path.join(failureDirectory, "compact-review-small-window.png") });
    await page.setViewportSize({ width: 1480, height: 960 });
    await commitReview.getByRole("button", { name: "Commit these 1 item(s)" }).click();
    await page.getByRole("heading", { name: "Commit completed" }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("checkbox", { name: /ordinary-001\.txt/u }).check();
    await page.getByRole("button", { name: "Move to this commit (1)" }).click();
    await page.getByRole("textbox", { name: "Commit Message" }).fill("Browser E2E cancelled preview");
    await page.getByRole("button", { name: "Review commit (1)" }).click();
    const cancelledReview = page.getByRole("dialog", { name: "Confirm SVN Commit" });
    await cancelledReview.getByRole("button", { name: "Cancel" }).click();
    await cancelledReview.waitFor({ state: "detached" });
    if (await page.getByRole("dialog", { name: "Confirm SVN Commit" }).count() > 0) {
      throw new Error("Cancelling review left a dialog open.");
    }
    await page.getByRole("button", { name: "Repository", exact: true }).click();
    await page.getByRole("menuitem", { name: "Check Repository" }).click();
    await page.locator(".incoming-layout").waitFor({ timeout: 15_000 });
    await page.getByText("ordinary-002.txt", { exact: false }).waitFor({ timeout: 15_000 });
    await page.getByText(externalIncoming.incomingPath, { exact: true }).waitFor({ timeout: 15_000 });
    const incomingGrid = page.getByRole("grid", { name: "Incoming Changes" });
    // The list only moves real focus on explicit keyboard navigation, so put
    // focus inside it with a real row click before pressing End.
    await page.locator('[role=row][aria-label="Working Copy: src/ordinary-002.txt"]').click();
    await incomingGrid.press("End");
    await page.locator('[role=row][tabindex="0"]').filter({ hasText: "external-0.txt" }).waitFor({ timeout: 15_000 });
    await page.locator('[role=row][aria-label="Working Copy: src/ordinary-002.txt"]').click();
    await page.locator('[role=row][aria-label*="External external-0:"]').click({ modifiers: ["Shift"] });
    await page.getByRole("button", { name: "Update Selected (3)" }).waitFor({ timeout: 15_000 });
    // Collapsing a group only changes display; the selection is kept, so the
    // count stays at 3 across collapse and expand.
    await page.locator(".incoming-group__header").first().getByRole("button", { name: "Collapse" }).click();
    await page.getByRole("button", { name: "Update Selected (3)" }).waitFor({ timeout: 15_000 });
    await page.locator(".incoming-group__header").first().getByRole("button", { name: "Expand" }).click();
    // Narrow back to the working-copy row alone with a plain click.
    await page.locator('[role=row][aria-label="Working Copy: src/ordinary-002.txt"]').click();
    await page.getByRole("button", { name: "Update Selected (1)" }).waitFor({ timeout: 15_000 });
    const incomingFilter = page.getByPlaceholder("Filter incoming paths");
    await incomingFilter.fill("missing-from-browser-e2e");
    await page.getByText("No incoming changes match this filter.").waitFor({ timeout: 15_000 });
    await incomingFilter.fill("");
    await page.getByText(externalIncoming.incomingPath, { exact: true }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "Update Selected (1)" }).click();
    await page.getByRole("dialog", { name: "Update Working Copy" })
      .getByRole("button", { name: "Review exact operation" }).click();
    await page.getByRole("dialog", { name: "Update Working Copy" })
      .getByRole("button", { name: "Update Working Copy" }).click();
    await page.getByRole("heading", { name: "Update completed" }).waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "Close", exact: true }).click();
    const binaryConflict = await createBinaryConflict(fixture);
    await page.getByRole("button", { name: "Update", exact: true }).click();
    await page.getByRole("heading", { name: /conflicts (still )?need attention/u }).waitFor({ timeout: 60_000 });
    // The terminal job heading can arrive before the postflight conflict scan.
    // Wait for its complete-state control so the quick-resolve menu is not
    // opened while the result grid is still being replaced by scan updates.
    await page.getByRole("button", { name: "Jump to next conflict" }).waitFor({ timeout: 15_000 });
    const conflictGrid = page.getByRole("grid", { name: "Update output" });
    await conflictGrid.focus();
    await page.getByRole("button", { name: `Conflict actions for ${incoming.conflictedPath}` }).click();
    const quickResolveMenu = await page.getByRole("menu", { name: `Resolve conflict in ${incoming.conflictedPath}` });
    await quickResolveMenu.getByRole("menuitem", { name: "Use mine" }).waitFor({ timeout: 15_000 }).catch(async (error) => {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; menu: ${await quickResolveMenu.innerText()}`);
    });
    await quickResolveMenu.press("Escape");
    await page.getByRole("button", { name: `Conflict actions for ${incoming.conflictedPath}` }).click();
    await page.getByRole("menu", { name: `Resolve conflict in ${incoming.conflictedPath}` }).press("Tab");
    await page.getByRole("menu", { name: `Resolve conflict in ${incoming.conflictedPath}` }).waitFor({ state: "detached" });
    // Execute both choices in the original result window. Opening the menu
    // alone does not exercise the App write-intent gate.
    for (const resolution of [
      { path: binaryConflict.path, choice: "Use theirs for whole file" },
      { path: incoming.conflictedPath, choice: "Use mine for conflicts" },
    ]) {
      await page.getByRole("button", { name: `Conflict actions for ${resolution.path}`, exact: true }).click();
      await page.getByRole("menu", { name: `Resolve conflict in ${resolution.path}`, exact: true })
        .getByRole("menuitem", { name: resolution.choice, exact: true }).click();
      const preview = page.getByRole("region", { name: "Conflict resolution preview", exact: true });
      await preview.getByRole("button", { name: "Apply", exact: true }).waitFor({ timeout: 8_000 });
      if (resolution.path === binaryConflict.path) {
        await page.screenshot({ path: path.join(failureDirectory, "inline-resolve-binary-preview.png") });
      }
      await preview.getByRole("button", { name: "Apply", exact: true }).click();
      await preview.waitFor({ state: "detached", timeout: 15_000 });
      await page.getByRole("button", { name: `Conflict actions for ${resolution.path}`, exact: true }).waitFor({ state: "detached", timeout: 15_000 });
    }
    if (!(await readFile(path.join(fixture.workingCopy, binaryConflict.path))).equals(binaryConflict.incoming)) {
      throw new Error("Binary quick resolve did not apply the incoming bytes");
    }
    if ((await readFile(conflictedFile, "utf8")) !== "browser e2e local conflict side\n") {
      throw new Error("Text quick resolve did not preserve the selected local content");
    }
    const resolvedStatus = await execFileAsync("svn", ["status", "--xml", binaryConflict.path, incoming.conflictedPath, "--non-interactive"], {
      cwd: fixture.workingCopy, shell: false, windowsHide: true, encoding: "utf8",
    });
    if (resolvedStatus.stdout.includes('item="conflicted"') || resolvedStatus.stdout.includes('tree-conflicted="true"')) {
      throw new Error("Quick resolution left an SVN conflict behind");
    }
    await page.screenshot({ path: path.join(failureDirectory, "inline-resolve-complete.png") });
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("button", { name: "Working Copy" }).focus();
    await page.getByRole("button", { name: "Working Copy" }).press("ArrowUp");
    await page.getByRole("menu", { name: "Working Copy" }).waitFor();
    await page.getByRole("menuitem", { name: "Open Conflict Editor" }).press("Escape");
    await page.locator(".working-copy-switcher__trigger").click();
    await page.getByRole("dialog", { name: "Working copies" }).waitFor();
    await page.getByRole("button", { name: "Close working-copy switcher" }).press("Shift+Tab");
    await page.getByRole("button", { name: "Add existing working copy…" }).press("Tab");
    await page.getByRole("button", { name: "Close working-copy switcher" }).press("Escape");
    const status = await execFileAsync("svn", ["status", "--non-interactive"], {
      cwd: fixture.workingCopy,
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    });
    if (!status.stdout.includes("ordinary-001.txt") || status.stdout.includes("ordinary-000.txt")) {
      throw new Error(`Unexpected isolated SVN status after workflow E2E: ${status.stdout}`);
    }
    if (consoleErrors.length) throw new Error(`Browser console errors: ${consoleErrors.join(" | ")}`);
    await context.tracing.stop();
    return {
      fixture: "isolated",
      committedPath: "src/ordinary-000.txt",
      cancelledPreviewPath: "src/ordinary-001.txt",
      updatedIncomingPath: incoming.incomingPath,
      updatedExternalIncomingPath: externalIncoming.incomingPath,
      quickResolveConflictPath: incoming.conflictedPath,
      binaryQuickResolvePath: binaryConflict.path,
    };
  } catch (error) {
    await mkdir(failureDirectory, { recursive: true });
    if (page) await page.screenshot({ path: path.join(failureDirectory, "workflow-e2e-failure.png"), fullPage: true }).catch(() => undefined);
    if (context) await context.tracing.stop({ path: path.join(failureDirectory, "workflow-e2e-failure.zip") }).catch(() => undefined);
    await writeFile(path.join(failureDirectory, "workflow-e2e-failure.txt"), `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`, "utf8");
    const diagnostics = [
      consoleErrors.length ? `console: ${consoleErrors.join(" | ")}` : undefined,
      failedRequests.length ? `requests: ${failedRequests.join(" | ")}` : undefined,
    ].filter(Boolean).join("; ");
    throw new Error(`${error instanceof Error ? error.message : String(error)}${diagnostics ? `; ${diagnostics}` : ""}`);
  } finally {
    await app?.close();
    await stop(service);
    await fixture.cleanup();
  }
}

if (path.resolve(process.argv[1] ?? "") === scriptPath) {
  runWorkflowE2e()
    .then((result) => process.stdout.write(`Workflow E2E passed: ${JSON.stringify(result)}\n`))
    .catch((error) => {
      process.stderr.write(`Workflow E2E failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
