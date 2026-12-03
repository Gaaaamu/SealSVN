import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createIsolatedSvnBenchmarkFixture } from "./release-benchmark-fixtures.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = path.join(root, ".qa/file-explorer");
const run = promisify(execFile);
const svn = process.env.SVN_TREE_WORKBENCH_SVN || "svn.exe";
const svnadmin = process.env.SVN_TREE_WORKBENCH_SVNADMIN || "svnadmin.exe";
const fixture = await createIsolatedSvnBenchmarkFixture({ svn, svnadmin, ordinaryFileCount: 3, topLevelExternalCount: 0 });
const env = { ...process.env, SVN_TREE_WORKBENCH_STATE_DIR: path.join(fixture.root, "state") };
delete env.ELECTRON_RUN_AS_NODE;
const { _electron } = await import("playwright");
// Runs in the project's own Electron; nothing is downloaded.
const driver = "electron";
const qaPath = (name) => path.join(output, name).replaceAll("\\", "/");
let service, desktop, vite;
const results = [];
const within = (promise, label) => Promise.race([promise, new Promise((_, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} timed out`)), 20_000); timer.unref();
})]);
try {
  await mkdir(output, { recursive: true });
  const command = (args) => run(svn, [...args, "--non-interactive"], { shell: false, windowsHide: true });
  for (const index of [0, 1]) await writeFile(path.join(fixture.workingCopy, `src/ordinary-00${index}.txt`), "local edit\n");
  const peer = path.join(fixture.root, "peer");
  await command(["checkout", pathToFileURL(fixture.primaryRepository).href + "/trunk", peer]);
  await writeFile(path.join(peer, "incoming.txt"), "incoming file\n");
  await writeFile(path.join(peer, "src/ordinary-002.txt"), "remote modified file\n");
  await command(["add", path.join(peer, "incoming.txt")]);
  await command(["commit", peer, "-m", "Incoming fixture"]);
  service = spawn(process.execPath, [path.join(root, "server/dist/standalone.mjs"), "--standalone", fixture.workingCopy, "--parent-stdio"], { env, shell: false, windowsHide: true, stdio: "pipe" });
  const url = await within(new Promise((resolve, reject) => {
    let text = "";
    service.stdout.on("data", chunk => { text += String(chunk); const match = /WORKBENCH_URL=(\S+)/u.exec(text); if (match) resolve(match[1]); });
    service.once("error", reject);
  }), "Standalone startup");
  const parsed = new URL(url);
  const headers = { Authorization: `Bearer ${decodeURIComponent(parsed.hash.slice(7))}`, Origin: parsed.origin, "Content-Type": "application/json" };
  const api = async (route, body) => {
    const response = await fetch(`${parsed.origin}/api/${route}`, { headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    assert.equal(response.status, 200, route); return response.json();
  };
  await api("commit-list/change", { mode: "add", paths: ["src/ordinary-001.txt"] });
  {
    const host = "electron";
    const entry = path.join(output, "electron.cjs");
    await writeFile(entry, "const {app,BrowserWindow}=require('electron');app.whenReady().then(()=>{const w=new BrowserWindow({show:false,width:1200,height:850,webPreferences:{contextIsolation:true,sandbox:true,backgroundThrottling:false}});w.loadURL(process.env.EXPLORER_SMOKE_URL);});app.on('window-all-closed',()=>app.quit());\n");
    desktop = await _electron.launch({ args: [entry], env: { ...env, EXPLORER_SMOKE_URL: url } });
    const page = await desktop.firstWindow();
    const errors = [], revealed = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/reveal-path", async route => {
      revealed.push(route.request().postDataJSON().path);
      await route.fulfill({ json: { path: fixture.workingCopy, usedParent: false, select: false } });
    });
    await page.goto(url, { waitUntil: "domcontentloaded" });
    const input = page.locator(".commit-composer textarea");
    await input.waitFor();
    await page.waitForFunction(() => document.querySelector('.changes-area--staged [data-row-id="file:src/ordinary-001.txt"]'));
    await input.fill("");
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      window.__typingGeometry = [];
      window.__measureTyping = true;
      const measure = () => {
        if (!window.__measureTyping) return;
        window.__typingGeometry.push([...document.querySelectorAll('.commit-composer, .changes-area--staged, .changes-area--rest')].map(element => {
          const box = element.getBoundingClientRect(); return [box.top, box.height];
        }).flat());
      }; measure();
      window.__typingTimer = setInterval(measure, 20);
    });
    await input.pressSequentially("Typing", { delay: 400 });
    await input.pressSequentially(" stays stable", { delay: 50 });
    await page.waitForTimeout(600);
    const measurements = await page.evaluate(() => { window.__measureTyping = false; clearInterval(window.__typingTimer); return window.__typingGeometry; });
    assert.ok(measurements.length > 30);
    const maxLayoutShift = Math.max(...measurements.flatMap(sample => sample.map((value, index) => Math.abs(value - measurements[0][index]))));
    assert.ok(maxLayoutShift < 0.5, `${host}: typing moved layout by ${maxLayoutShift}px`);
    assert.equal(await page.locator(".commit-draft-status").count(), 0);
    assert.equal((await api("commit-list")).message, "Typing stays stable");
    await page.screenshot({ path: path.join(output, `${host}-typing-stable.png`) });
    for (const [area, filename] of [["rest", "ordinary-000"], ["staged", "ordinary-001"]]) {
      await page.locator(`.changes-area--${area} [data-row-id="file:src/${filename}.txt"]`).click({ button: "right" });
      await page.getByRole("menuitem", { name: "在文件资源管理器中定位", exact: true }).waitFor();
      if (area === "rest") await page.screenshot({ path: path.join(output, `${host}-local-context.png`) });
      await page.getByRole("menuitem", { name: "在文件资源管理器中定位", exact: true }).click();
      assert.equal(revealed.at(-1), `src/${filename}.txt`);
    }
    await page.getByRole("button", { name: "工作副本", exact: true }).click();
    await page.getByRole("menuitem", { name: "在文件资源管理器中打开", exact: true }).click();
    assert.equal(revealed.at(-1), ".");
    await page.getByRole("button", { name: "仓库", exact: true }).click();
    await page.getByRole("menuitem", { name: "显示待更新变更", exact: true }).click();
    await page.locator(".incoming-panel").getByRole("button", { name: "检查仓库", exact: true }).click();
    const incoming = page.locator(".incoming-row").filter({ hasText: "ordinary-002.txt" });
    await incoming.waitFor();
    await incoming.click({ button: "right" });
    await page.getByRole("menuitem", { name: "在文件资源管理器中定位", exact: true }).waitFor();
    await page.screenshot({ path: path.join(output, `${host}-incoming-context.png`) });
    await page.getByRole("menuitem", { name: "在文件资源管理器中定位", exact: true }).click();
    assert.equal(path.resolve(revealed.at(-1)), path.join(fixture.workingCopy, "src/ordinary-002.txt"));
    assert.deepEqual(errors, []);
    results.push({ host, layoutSamples: measurements.length, maxLayoutShift, revealed });
    await desktop.close(); desktop = undefined;
  }
  // Native shell smoke: use an isolated Unicode/comma path and inspect Explorer's actual selection.
  const nativeFile = path.join(fixture.workingCopy, "中文, @ & (file).txt");
  await writeFile(nativeFile, "native selection fixture\n");
  const shellProbe = path.join(output, "inspect-explorer.ps1");
  await writeFile(shellProbe, "$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n$s=New-Object -ComObject Shell.Application\n@($s.Windows() | ForEach-Object { try { [pscustomobject]@{id=$_.HWND;visible=[bool]$_.Visible;path=$_.Document.Folder.Self.Path;selected=@($_.Document.SelectedItems() | ForEach-Object {$_.Path})} } catch {} }) | ConvertTo-Json -Depth 4 -Compress\n");
  const inspect = async () => JSON.parse((await run("powershell.exe", ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", shellProbe], { shell: false, windowsHide: true, encoding: "utf8" })).stdout || "[]");
  const before = await inspect();
  try {
    await api("reveal-path", { path: nativeFile });
    let matched;
    for (let attempt = 0; attempt < 20; attempt++) {
      const windows = await inspect();
      matched = windows.find(window => window.selected?.includes(nativeFile));
      if (matched) break;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok(matched, "Native Explorer must select the exact Unicode/comma filename");
    // A hidden helper used to leave Explorer windows created but invisible.
    assert.equal(matched.visible, true, "Native Explorer window must be visible");
    const missing = await api("reveal-path", { path: "missing/remote-only.txt" });
    assert.equal(missing.usedParent, true); assert.equal(missing.path, fixture.workingCopy);
    await api("reveal-path", { path: "." });
    let opened;
    for (let attempt = 0; attempt < 20 && !opened; attempt++) {
      opened = (await inspect()).find(window => window.path === fixture.workingCopy && !before.some(previous => previous.id === window.id));
      if (!opened) await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok(opened?.visible, "Opening the working copy must show a visible Explorer window of that folder");
    results.push({ host: "native-explorer", selectedExactFile: true, openedWorkingCopy: true, missingParentFallback: true });
  } finally {
    // Close only new Explorer windows belonging to this fixture, never a user's pre-existing window.
    const beforeIds = before.map(window => Number(window.id));
    const cleanup = path.join(output, "close-fixture-explorer.ps1");
    await writeFile(cleanup, `$s=New-Object -ComObject Shell.Application\n$before=@(${beforeIds.join(",")})\n$s.Windows() | ForEach-Object { try { if ($before -notcontains $_.HWND -and $_.Document.Folder.Self.Path -eq '${fixture.workingCopy.replaceAll("'", "''")}') {$_.Quit()} } catch {} }\n`);
    await run("powershell.exe", ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", cleanup], { shell: false, windowsHide: true });
  }
  const { createServer } = await import(pathToFileURL(path.join(root, "ui/node_modules/vite/dist/node/index.js")).href);
  vite = await createServer({ root: path.join(root, "ui"), configFile: path.join(root, "ui/vite.config.mjs"), optimizeDeps: { holdUntilCrawlEnd: false }, server: { host: "127.0.0.1", port: 0 }, plugins: [{
    name: "explorer-operation-fixture", configureServer(instance) {
      instance.middlewares.use((request, response, next) => {
        if (!request.url?.startsWith("/__operation-results")) return next();
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end('<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"></head><body><div id="root"></div><script type="module" src="/tests/fixtures/operation-results.tsx"></script></body></html>');
      });
    },
  }] });
  await vite.listen();
  for (const route of ["/", "/src/components/ChangesView.tsx", "/src/components/IncomingChangesView.tsx", "/src/lib/file-explorer.ts"]) {
    const response = await fetch(new URL(route, vite.resolvedUrls.local[0])); assert.equal(response.status, 200); await response.text();
  }
  {
    const host = "electron";
    const fixtureUrl = new URL("/__operation-results?mode=update", vite.resolvedUrls.local[0]).href;
    desktop = await _electron.launch({ args: [path.join(output, "electron.cjs")], env: { ...env, EXPLORER_SMOKE_URL: fixtureUrl } });
    const page = await desktop.firstWindow();
    await page.goto(fixtureUrl, { waitUntil: "networkidle" });
    const row = page.locator('.operation-progress__row:not(.operation-progress__row--diagnostic)').filter({ hasText: "Attack_1.uasset" });
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "在文件资源管理器中定位", exact: true }).waitFor();
    await page.screenshot({ path: path.join(output, `${host}-updated-context.png`) });
    await page.getByRole("menuitem", { name: "在文件资源管理器中定位", exact: true }).click();
    assert.match(await page.evaluate(() => document.documentElement.dataset.revealedPath), /Attack_1\.uasset$/u);
    await desktop.close(); desktop = undefined;
    results.push({ host, updatedResultContext: true });
  }
  await writeFile(path.join(output, "result.json"), JSON.stringify({ passed: true, driver, vite: true, results }, null, 2));
  process.stdout.write("Electron, native Explorer and Vite checks passed.\n");
} finally {
  await within(Promise.all([desktop?.close(), vite?.close()]), "UI cleanup");
  if (service && service.exitCode === null) { const closed = once(service, "exit"); service.stdin.end(); await within(closed, "Standalone exit"); }
  // Runtime closes naturally after its GUI lease; allow Windows handles to settle.
  await new Promise(resolve => setTimeout(resolve, 1200));
  await fixture.cleanup();
}
process.exit(0);
