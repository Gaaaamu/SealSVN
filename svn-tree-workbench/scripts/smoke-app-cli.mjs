import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import packageMetadata from "../package.json" with { type: "json" };
import { createIsolatedSvnBenchmarkFixture } from "./release-benchmark-fixtures.mjs";
import { requireDesktopArtifact } from "./desktop-artifact.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const portable = process.argv[2] === "--portable";
const appDirectory = path.resolve(portable ? path.join(root, "release/win-unpacked") : process.argv[2] ?? path.join(root, "release/win-unpacked"));
let executable = portable ? path.resolve(process.argv[3] ?? await requireDesktopArtifact(path.join(root, "release"), packageMetadata)) : path.join(appDirectory, "SealSVN.exe");
let launcher = portable ? executable : path.join(appDirectory, "sealsvn.com");
await Promise.all([access(launcher), access(executable)]);
const runFile = promisify(execFile);
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
function alive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function until(predicate, description, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await predicate()) return; await wait(100); }
  throw new Error(description);
}

async function startMcp(environment, readOnly = false) {
  const child = spawn(launcher, ["mcp", ...(readOnly ? ["--read-only"] : [])], {
    env: environment, shell: false, windowsHide: true, stdio: "pipe",
  });
  const pending = new Map();
  let sequence = 0;
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let message;
    try { message = JSON.parse(line); }
    catch {
      for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error("App MCP wrote non-JSON stdout.")); }
      pending.clear();
      child.stdin.end();
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  const request = (method, params) => new Promise((resolveRequest, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`App MCP ${method} timed out: ${stderr}`)); }, 20_000);
    pending.set(id, { resolve: resolveRequest, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  let initialized;
  try { initialized = await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "app-only-acceptance", version: "1" } }); }
  catch (error) { child.stdin.end(); child.kill(); lines.close(); throw error; }
  assert.equal(initialized.serverInfo.version, packageMetadata.version);
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  let closing;
  return {
    request,
    call: (name, args = {}) => request("tools/call", { name, arguments: args }),
    close: () => closing ??= (async () => {
      const before = Date.now();
      const exited = once(child, "exit");
      child.stdin.end();
      await until(() => child.exitCode !== null, "App MCP did not exit naturally after stdin EOF.", 8_000);
      const [code, signal] = await exited;
      lines.close();
      assert.equal(code, 0);
      assert.equal(signal, null);
      assert.equal(stderr, "");
      return Date.now() - before;
    })(),
  };
}

function toolData(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent.data;
}

const fixture = await createIsolatedSvnBenchmarkFixture({ svn: "svn", svnadmin: "svnadmin" });
const state = path.join(fixture.root, "app-only-state");
await mkdir(state);
const extraction = path.join(fixture.root, "temp");
await mkdir(extraction);
if (portable) {
  const distribution = path.join(fixture.root, "单文件 入口");
  await mkdir(distribution);
  const target = path.join(distribution, "SealSVN portable.exe");
  await copyFile(executable, target);
  executable = target;
  launcher = target;
  assert.deepEqual(await readdir(distribution), ["SealSVN portable.exe"]);
}
await writeFile(path.join(fixture.workingCopy, "src/ordinary-000.txt"), "App CLI acceptance modification\n");
const windows = process.env.SystemRoot ?? "C:/Windows";
const environment = {
  ...process.env,
  // The App subprocesses cannot discover the developer machine's Node/npm.
  PATH: [path.join(windows, "System32"), path.join(windows, "System32/WindowsPowerShell/v1.0"), windows].join(path.delimiter),
  SVN_TREE_WORKBENCH_STATE_DIR: state,
  TEMP: extraction, TMP: extraction,
  // The portable records its fixed program directory here instead of the
  // user's %LOCALAPPDATA%\SealSVN, and installs below it.
  ...(portable ? { SEALSVN_PORTABLE_HOME: path.join(fixture.root, "portable-home") } : {}),
};
delete environment.ELECTRON_RUN_AS_NODE;
delete environment.PORTABLE_EXECUTABLE_FILE;
const programDirectory = portable ? path.join(environment.SEALSVN_PORTABLE_HOME, "app") : appDirectory;
const noTemporaryExtraction = async () => assert.deepEqual((await readdir(extraction)).filter(name => name.startsWith("sealsvn-portable-")), [],
  "The portable must not extract into %TEMP%.");
const cli = async (args, input, program = launcher, env = environment) => {
  const child = spawn(program, args, { env, cwd: fixture.root, shell: false, windowsHide: true, stdio: "pipe" });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const finished = once(child, "close");
  child.stdin.end(input);
  // Only the first portable call installs the program directory.
  await until(() => child.exitCode !== null, "App CLI did not exit.", portable ? 60_000 : 25_000);
  const [code] = await finished;
  return { code, stdout, stderr };
};
let first, second, gui, backendPid;
try {
  for (const program of ["node.exe", "npm.cmd"]) {
    await assert.rejects(runFile(path.join(windows, "System32/where.exe"), [program], { env: environment, windowsHide: true, shell: false }), (error) => error.code === 1);
  }
  let callClock = Date.now();
  const version = await cli(["--version"]);
  const firstCallMs = Date.now() - callClock;
  assert.equal(version.code, 0, version.stderr);
  assert.equal(version.stdout.trim(), packageMetadata.version);
  assert.equal(version.stderr, "");
  callClock = Date.now();
  const help = await cli(["--help"]);
  const secondCallMs = Date.now() - callClock;
  assert.equal(help.code, 0);
  if (portable) {
    await access(path.join(programDirectory, ".sealsvn-portable.json"));
    await access(path.join(programDirectory, "Uninstall SealSVN.exe"));
    assert.deepEqual(JSON.parse(await readFile(path.join(environment.SEALSVN_PORTABLE_HOME, "portable.json"), "utf8")),
      { schemaVersion: 1, appDirectory: programDirectory });
    await noTemporaryExtraction();
  }
  assert.match(help.stdout, /sealsvn\.com mcp/u);
  // MCP hosts must point at the program folder's console entry, which survives
  // in-place updates, never at the portable file that was launched.
  const mcpConfig = await cli(["mcp-config", "--read-only"]);
  assert.equal(mcpConfig.code, 0, mcpConfig.stderr);
  assert.deepEqual(JSON.parse(mcpConfig.stdout).result,
    { name: "sealsvn", command: path.join(programDirectory, "sealsvn.com"), args: ["mcp", "--read-only"] });
  for (const locale of ["zh-CN", "en-US"]) {
    const guide = await cli(["guide", "--locale", locale]);
    assert.equal(guide.code, 0, guide.stderr);
    assert.equal(guide.stderr, "");
    assert.match(guide.stdout, /expectedRevision/u);
    assert.match(guide.stdout, /RUNTIME_INCOMPATIBLE/u);
    assert.match(guide.stdout, /mcp-config/u);
  }
  assert.deepEqual(await readdir(state), [], "Reading the guide must not initialize backend state.");
  // The Agent skill names this program folder, installs into an isolated home
  // with a junction for another Agent, and Remove takes all of it back.
  const skillText = await cli(["skill", "print"]);
  assert.equal(skillText.code, 0, skillText.stderr);
  assert.ok(skillText.stdout.includes(`& "${path.join(programDirectory, "sealsvn.com")}" status`), "The skill must name the program folder's sealsvn.com.");
  const skillHome = path.join(fixture.root, "skill-home");
  const skillEnvironment = { ...environment, USERPROFILE: skillHome };
  const agentSkills = path.join(skillHome, ".claude", "skills");
  const skillInstall = await cli(["skill", "install", "--link", agentSkills], undefined, launcher, skillEnvironment);
  assert.equal(skillInstall.code, 0, skillInstall.stderr);
  assert.deepEqual(JSON.parse(skillInstall.stdout).result.links, [path.join(agentSkills, "sealsvn")]);
  assert.equal(await readFile(path.join(agentSkills, "sealsvn", "SKILL.md"), "utf8"), skillText.stdout);
  const skillRemove = await cli(["skill", "remove"], undefined, launcher, skillEnvironment);
  assert.equal(skillRemove.code, 0, skillRemove.stderr);
  assert.deepEqual(JSON.parse(skillRemove.stdout).result.installed, false);
  assert.deepEqual(await readdir(agentSkills), []);
  assert.deepEqual(await readdir(state), [], "Removing the skill must leave no record behind.");
  const started = await Promise.allSettled([startMcp(environment), startMcp(environment, true)]);
  first = started[0].status === "fulfilled" ? started[0].value : undefined;
  second = started[1].status === "fulfilled" ? started[1].value : undefined;
  for (const item of started) if (item.status === "rejected") throw item.reason;
  const stateResult = await cli(["runtime"]);
  assert.equal(stateResult.code, 0, stateResult.stderr);
  const runtime = JSON.parse(stateResult.stdout);
  assert.equal(runtime.ok, true);
  assert.match(runtime.result.engine.node, /^\d+\.\d+\.\d+$/u);
  assert.equal(runtime.result.engine.electron, packageMetadata.devDependencies.electron);
  backendPid = runtime.runtime.pid;
  const [firstCaps, secondCaps, health] = await Promise.all([first.call("capabilities"), second.call("capabilities"), cli(["health"])]);
  assert.equal(toolData(firstCaps).architecture.runtime.pid, backendPid);
  assert.equal(toolData(secondCaps).architecture.runtime.generation, runtime.runtime.generation);
  assert.equal(JSON.parse(health.stdout).runtime.pid, backendPid);
  const listing = await first.request("tools/list", {});
  assert.deepEqual(listing.tools.map((tool) => tool.name).sort(), toolData(firstCaps).agentTools.sort());
  const statusInput = JSON.stringify({ path: fixture.workingCopy });
  const status = await cli(["call", "status", "--input", "-", "--read-only"], statusInput);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).ok, true);
  const draft = toolData(await first.call("commit_list_add", { path: fixture.workingCopy, paths: ["src/ordinary-000.txt"] }));
  const message = '只安装 App\n保留 $(`literal`) 与 "引号" 和 \\路径';
  const inputPath = path.join(fixture.root, "中文 输入.json");
  await writeFile(inputPath, JSON.stringify({ path: fixture.workingCopy, expectedRevision: draft.revision, message }));
  const saved = await cli(["call", "commit_message_set", "--input", path.basename(inputPath)]);
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(toolData(await second.call("commit_list", { path: fixture.workingCopy })).message, message);
  await assert.rejects(second.call("commit_list_remove", { path: fixture.workingCopy, paths: ["src/ordinary-000.txt"] }), /read-only/u);
  const opened = toolData(await first.call("open_workbench", { path: fixture.workingCopy, readOnly: false }));
  assert.equal(opened.readOnly, true);
  // The real GUI connects to the same process; no service objects are mocked.
  gui = spawn(executable, ["--desktop-smoke", "--desktop-smoke-hold"], { env: environment, shell: false, windowsHide: true, stdio: "ignore" });
  const guiExit = once(gui, "exit");
  let sawGuiConnection = false;
  await until(async () => {
    const observed = await cli(["runtime"]);
    const value = JSON.parse(observed.stdout);
    assert.equal(value.runtime.pid, backendPid);
    sawGuiConnection ||= value.result.clients >= 4;
    return sawGuiConnection;
  }, "The GUI did not join the App CLI/MCP runtime.", 15_000);
  const [guiCode] = await guiExit;
  assert.equal(guiCode, 0);
  assert.equal(alive(backendPid), true);
  assert.equal(toolData(await first.call("commit_list", { path: fixture.workingCopy })).message, message);
  const failed = await cli(["call", "status", "--input", "-"], "[]");
  assert.equal(failed.code, 2);
  assert.equal(JSON.parse(failed.stdout).error.code, "CLI_ARGUMENTS");
  const unknown = await cli(["call", "unknown_tool"]);
  assert.equal(unknown.code, 1);
  assert.equal(JSON.parse(unknown.stdout).ok, false);
  const firstExitMs = await first.close();
  assert.equal(toolData(await second.call("capabilities")).architecture.runtime.pid, backendPid);
  const secondExitMs = await second.close();
  await until(() => !alive(backendPid), "The App backend did not exit after its final client.");
  if (portable) await noTemporaryExtraction();
  const evidence = {
    passed: true, version: packageMetadata.version, portable, externalNodeOnPath: false,
    embeddedNode: runtime.result.engine.node, twoMcpGuiCliSameRuntime: true, sharedUnicodeDraft: true,
    readOnlyEnforced: true, agentBrowserReadOnly: true, mcpNaturalExitMs: [firstExitMs, secondExitMs], backendExited: true,
    relativeInputPath: true, firstCallMs, secondCallMs,
    ...(portable ? { singleExecutable: true, fixedProgramDirectory: true, noTemporaryExtraction: true } : {}),
  };
  await mkdir(path.join(root, ".qa"), { recursive: true });
  await writeFile(path.join(root, portable ? ".qa/portable-cli-acceptance.json" : ".qa/app-cli-acceptance.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  process.stdout.write(`App CLI/MCP acceptance passed: ${JSON.stringify(evidence)}\n`);
} catch (error) {
  // A cleanup failure must not hide the assertion that triggered cleanup.
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  throw error;
} finally {
  if (gui && gui.exitCode === null) gui.kill();
  await Promise.allSettled([first?.close(), second?.close()]);
  if (backendPid) await until(() => !alive(backendPid), "App acceptance backend remained active.", 35_000);
  for (let attempt = 0; ; attempt++) {
    try { await fixture.cleanup(); break; }
    catch (error) {
      if (attempt >= 20 || !["EPERM", "EBUSY", "ENOTEMPTY"].includes(error.code)) throw error;
      await wait(200);
    }
  }
}
