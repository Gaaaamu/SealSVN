import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compilePortableLauncher } from "../../scripts/portable-launcher-build.mjs";

const run = promisify(execFile);

/** The name Task Manager shows for the program running these tests. */
async function displayNameOf(executable) {
  const quoted = `'${executable.replaceAll("'", "''")}'`;
  const { stdout } = await run("powershell", ["-NoProfile", "-Command", `(Get-Item -LiteralPath ${quoted}).VersionInfo.FileDescription`]);
  return stdout.trim() || path.parse(executable).name;
}
const project = path.resolve(import.meta.dirname, "../..");
const windows = process.env.SystemRoot ?? "C:/Windows";
const compiler = path.join(windows, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
const powershell = path.join(windows, "System32/WindowsPowerShell/v1.0/powershell.exe");
const UNINSTALLER = "Uninstall SealSVN.exe";
const MARKER = ".sealsvn-portable.json";
let root, temp, state, v1, v1b, v2, rejected;
const children = new Set();
const wait = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
async function until(predicate, description, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await predicate()) return; await wait(100); }
  throw new Error(description);
}
const exists = (target) => stat(target).then(() => true, () => false);
const execute = async (program, args) => {
  try { return await run(program, args, { shell: false, windowsHide: true, timeout: 120_000 }); }
  catch (error) { throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join("\n")); }
};
const environment = (home) => ({
  ...process.env, TEMP: temp, TMP: temp, SVN_TREE_WORKBENCH_STATE_DIR: state,
  SEALSVN_PORTABLE_HOME: home, PORTABLE_TEST_MARKER: path.join(home, "..", `${path.basename(home)}-gui.json`),
  PORTABLE_EXECUTABLE_FILE: "inherited-value-must-not-reach-the-app",
});
function child(args, home, target = v1.executable) {
  const process = spawn(target, args, { env: environment(home), cwd: root, shell: false, windowsHide: true, stdio: "pipe" });
  children.add(process);
  process.once("exit", () => children.delete(process));
  return process;
}
async function invoke(args, home, target = v1.executable, input = Buffer.alloc(0)) {
  const process = child(args, home, target);
  const stdout = [], stderr = [];
  process.stdout.on("data", value => stdout.push(value));
  process.stderr.on("data", value => stderr.push(value));
  const finished = once(process, "close");
  process.stdin.end(input);
  const [code] = await finished;
  return { code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
}
const json = async (file) => JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/u, ""));
const home = async (name) => { const directory = path.join(root, "homes", name); await mkdir(path.dirname(directory), { recursive: true }); return directory; };
const appOf = (directory) => path.join(directory, "app");
async function siblings(directory) {
  return (await readdir(path.dirname(directory))).filter(name => /\.(staging|old|removing)-[0-9a-f]{32}$/u.test(name));
}
async function kill(process) {
  if (process.exitCode !== null) return;
  await run(path.join(windows, "System32/taskkill.exe"), ["/PID", String(process.pid), "/T", "/F"], { windowsHide: true }).catch(() => undefined);
  if (process.exitCode === null) await once(process, "exit");
}

async function buildApp(directory, version) {
  await mkdir(directory, { recursive: true });
  const source = path.join(root, "Adapter.cs");
  await execute(compiler, ["/nologo", "/target:exe", "/reference:System.Web.Extensions.dll", `/out:${path.join(directory, "SealSVN.exe")}`, source]);
  await copyFile(path.join(directory, "SealSVN.exe"), path.join(directory, "sealsvn.com"));
  await mkdir(path.join(directory, "resources"));
  await writeFile(path.join(directory, "resources", "payload-version.txt"), version);
  const zip = path.join(root, `app-${version}.zip`);
  await execute(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(project, "scripts/package-app-directory.ps1"), "-SourcePath", directory, "-DestinationPath", zip]);
  return zip;
}
async function launcher(payload, version, name) {
  const workDirectory = path.join(root, `build-${name}`);
  await mkdir(workDirectory);
  const target = path.join(root, `${name}.exe`);
  // Product name as in a release, so the launcher is seen through when naming who runs SealSVN.
  const assemblyInfo = path.join(workDirectory, "AssemblyInfo.cs");
  await writeFile(assemblyInfo, 'using System.Reflection;\n[assembly: AssemblyProduct("SealSVN")]\n');
  const { build } = await compilePortableLauncher({ projectRoot: project, payload, version, target, workDirectory, assemblyInfo, optimize: false, windows });
  return { executable: target, build };
}

// Each case starts several real processes (launcher, App, uninstaller copies);
// under a parallel full suite they need more than the default 30 s.
describe.skipIf(process.platform !== "win32")("portable fixed-location launcher", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-native-entry-"));
    temp = path.join(root, "temp");
    state = path.join(root, "state");
    await Promise.all([mkdir(temp), mkdir(state)]);
    await writeFile(path.join(root, "Adapter.cs"), `using System; using System.IO; using System.Text; using System.Web.Script.Serialization;
class Adapter { public static int Main(string[] args) {
  Console.InputEncoding=new UTF8Encoding(false); Console.OutputEncoding=new UTF8Encoding(false);
  var json=new JavaScriptSerializer { MaxJsonLength=8000000 };
  var entry=Environment.GetCommandLineArgs()[0];
  if(args.Length>0 && args[0]=="hold-pipes") { System.Threading.Thread.Sleep(30000); return 0; }
  if(args.Length>0 && args[0]=="hold") { Console.WriteLine("HOLDING"); Console.Out.Flush(); System.Threading.Thread.Sleep(60000); return 0; }
  if(args.Length>0 && args[0]=="leave-descendant") {
    var background=System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(entry,"hold-pipes") { UseShellExecute=false,CreateNoWindow=true });
    Console.WriteLine(json.Serialize(new { pid=background.Id,entry })); return 0;
  }
  if(args.Length==0 || args[0]=="--desktop-smoke") { File.WriteAllText(Environment.GetEnvironmentVariable("PORTABLE_TEST_MARKER"),json.Serialize(new { args, entry, cwd=Environment.CurrentDirectory })); return args.Length==0 ? 0 : 5; }
  if(args[0]=="mcp") { string line; while((line=Console.ReadLine())!=null) { Console.WriteLine(line); Console.Out.Flush(); } return 0; }
  using(var bytes=new MemoryStream()) { Console.OpenStandardInput().CopyTo(bytes); Console.WriteLine(json.Serialize(new { args, entry, input=Convert.ToBase64String(bytes.ToArray()), cwd=Environment.CurrentDirectory,
    portable=Environment.GetEnvironmentVariable("PORTABLE_EXECUTABLE_FILE"), version=File.ReadAllText(Path.Combine(Path.GetDirectoryName(entry),"resources","payload-version.txt")) })); }
  Console.Error.Write("diagnostic"); return 7;
} }`);
    const first = await buildApp(path.join(root, "app-1"), "1.0.0");
    const second = await buildApp(path.join(root, "app-2"), "1.0.1");
    const rebuilt = await buildApp(path.join(root, "app-1b"), "1.0.0-b");
    const malicious = path.join(root, "invalid.zip");
    const script = path.join(root, "make-invalid.ps1");
    await writeFile(script, `param([string]$OutputPath)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$archive=[IO.Compression.ZipFile]::Open($OutputPath,[IO.Compression.ZipArchiveMode]::Create)
$entry=$archive.CreateEntry('../escaped.txt')
$stream=$entry.Open()
$stream.WriteByte(65)
$stream.Dispose()
$archive.Dispose()
`);
    await execute(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, malicious]);
    [v1, v2, rejected, v1b] = await Promise.all([
      launcher(first, "1.0.0", "Portable with space"), launcher(second, "1.0.1", "Portable next"), launcher(malicious, "1.0.0", "Invalid"),
      // Same version number, different App payload, therefore a different build id.
      launcher(rebuilt, "1.0.0", "Portable rebuilt"),
    ]);
  }, 180_000);

  afterAll(async () => {
    for (const process of [...children]) await kill(process);
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });

  it("installs once into the default location, records it, and preserves byte streams, arguments, cwd and exit codes", async () => {
    const directory = await home("first");
    const legacy = path.join(temp, `sealsvn-portable-${"a".repeat(32)}`);
    await mkdir(legacy);
    const input = Buffer.alloc(256 * 1024);
    for (let index = 0; index < input.length; index++) input[index] = index % 256;
    const args = ["call", "中文 空格", 'quotes " and \\ending\\', "", "$(`literal`)\nnext line"];
    const result = await invoke(args, directory, v1.executable, input);
    expect(result.code).toBe(7);
    expect(result.stderr).toBe("diagnostic");
    const output = JSON.parse(result.stdout);
    expect(output.args).toEqual(args);
    expect(output.cwd).toBe(root);
    expect(output.portable).toBeNull();
    expect(path.dirname(output.entry)).toBe(appOf(directory));
    expect(Buffer.from(output.input, "base64")).toEqual(input);
    expect(await json(path.join(directory, "portable.json"))).toEqual({ schemaVersion: 1, appDirectory: appOf(directory) });
    expect(await json(path.join(appOf(directory), MARKER))).toMatchObject({ build: v1.build, version: "1.0.0" });
    expect(await exists(path.join(appOf(directory), UNINSTALLER))).toBe(true);
    expect((await readdir(directory)).sort()).toEqual(["app", "portable.json"]);
    // Nothing is extracted to %TEMP%; the old per-call extraction is cleaned.
    expect(await readdir(temp)).toEqual([]);
  });

  it("starts the installed program again without extracting", async () => {
    const directory = await home("first");
    const sentinel = path.join(appOf(directory), "resources", "sentinel.txt");
    await writeFile(sentinel, "kept");
    const before = await stat(path.join(appOf(directory), "SealSVN.exe"));
    const started = Date.now();
    const result = await invoke(["call"], directory);
    const elapsed = Date.now() - started;
    expect(result.code).toBe(7);
    expect(await readFile(sentinel, "utf8")).toBe("kept");
    expect((await stat(path.join(appOf(directory), "SealSVN.exe"))).mtimeMs).toBe(before.mtimeMs);
    expect(elapsed).toBeLessThan(10_000);
  });

  it("streams MCP responses before stdin closes and exits on EOF", async () => {
    const process = child(["mcp"], await home("first"));
    const lines = createInterface({ input: process.stdout });
    const finished = once(process, "close");
    let stderr = "";
    process.stderr.on("data", value => { stderr += value; });
    for (const text of ['{"id":1,"text":"中文"}', '{"id":2}']) {
      const reply = once(lines, "line");
      process.stdin.write(text + "\n");
      expect((await reply)[0]).toBe(text);
      expect(process.exitCode).toBeNull();
    }
    process.stdin.end();
    expect((await finished)[0]).toBe(0);
    expect(stderr).toBe("");
    lines.close();
  });

  it("stops its adapter if the caller stops reading MCP output", async () => {
    const process = child(["mcp"], await home("first"));
    const finished = once(process, "close");
    process.stderr.resume();
    process.stdin.on("error", () => {});
    process.stdout.destroy();
    process.stdin.write("response to a closed caller\n");
    expect((await finished)[0]).toBe(1);
    process.stdin.destroy();
  });

  it("drains final output and exits while a descendant still holds inherited pipes", async () => {
    const directory = await home("first");
    const result = await invoke(["leave-descendant"], directory);
    const { pid, entry } = JSON.parse(result.stdout);
    try {
      expect(path.dirname(entry)).toBe(appOf(directory));
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(() => process.kill(pid, 0)).not.toThrow();
    } finally {
      try { process.kill(pid); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  });

  it("opens the GUI from the recorded directory without waiting for it, and automation never prompts", async () => {
    const bytes = await readFile(v1.executable);
    const pe = bytes.readUInt32LE(0x3c);
    expect(bytes.readUInt16LE(pe + 24 + 68)).toBe(2); // Windows GUI subsystem, no console window.
    const directory = await home("first");
    const marker = environment(directory).PORTABLE_TEST_MARKER;
    const gui = await invoke([], directory);
    expect(gui.code).toBe(0);
    await until(() => exists(marker), "The GUI entry did not start.");
    const opened = await json(marker);
    expect(opened.args).toEqual([]);
    expect(opened.entry).toBe(path.join(appOf(directory), "SealSVN.exe"));
    expect(opened.cwd).toBe(appOf(directory));
    // --desktop-smoke on a fresh home installs to the default without a dialog
    // and returns the GUI's own exit code.
    const fresh = await home("automation");
    const smoke = await invoke(["--desktop-smoke"], fresh);
    expect(smoke.code).toBe(5);
    expect((await json(environment(fresh).PORTABLE_TEST_MARKER)).entry).toBe(path.join(appOf(fresh), "SealSVN.exe"));
  });

  it("updates a different build in place in the same directory and leaves no intermediate directories", async () => {
    const directory = await home("update");
    expect((await invoke(["call"], directory)).code).toBe(7);
    await writeFile(path.join(appOf(directory), "stale.txt"), "old");
    const updated = await invoke(["call"], directory, v2.executable);
    expect(updated.code).toBe(7);
    const output = JSON.parse(updated.stdout);
    expect(output.version).toBe("1.0.1");
    expect(path.dirname(output.entry)).toBe(appOf(directory));
    expect(await json(path.join(appOf(directory), MARKER))).toMatchObject({ build: v2.build, version: "1.0.1" });
    expect(await exists(path.join(appOf(directory), "stale.txt"))).toBe(false);
    expect(await siblings(appOf(directory))).toEqual([]);
    expect(await json(path.join(directory, "portable.json"))).toEqual({ schemaVersion: 1, appDirectory: appOf(directory) });
  });

  it("never downgrades a newer installation: an older portable starts the installed program, even while it runs", async () => {
    const directory = await home("newer");
    expect(JSON.parse((await invoke(["call"], directory, v2.executable)).stdout).version).toBe("1.0.1");
    const older = await invoke(["call", "older entry"], directory, v1.executable);
    expect(older.code).toBe(7);
    expect(older.stderr).toBe("diagnostic");
    const output = JSON.parse(older.stdout);
    expect(output.version).toBe("1.0.1");
    expect(output.args).toEqual(["call", "older entry"]);
    expect(path.dirname(output.entry)).toBe(appOf(directory));
    expect(await json(path.join(appOf(directory), MARKER))).toMatchObject({ build: v2.build, version: "1.0.1" });
    // While the newer installation runs, the older portable is not blocked either.
    const holder = child(["hold"], directory, v2.executable);
    const lines = createInterface({ input: holder.stdout });
    expect((await once(lines, "line"))[0]).toBe("HOLDING");
    try {
      const mcp = child(["mcp"], directory, v1.executable);
      const replies = createInterface({ input: mcp.stdout });
      const reply = once(replies, "line");
      mcp.stdin.write('{"id":1}\n');
      expect((await reply)[0]).toBe('{"id":1}');
      const finished = once(mcp, "close");
      mcp.stdin.end();
      expect((await finished)[0]).toBe(0);
      replies.close();
      const running = await invoke(["call"], directory, v1.executable);
      expect(running.code).toBe(7);
      expect(JSON.parse(running.stdout).version).toBe("1.0.1");
    } finally {
      lines.close();
      await kill(holder);
    }
    expect(await json(path.join(appOf(directory), MARKER))).toMatchObject({ build: v2.build });
    expect(await siblings(appOf(directory))).toEqual([]);
  });

  it("replaces an installation with the same version but a different build id", async () => {
    const directory = await home("rebuild");
    expect(JSON.parse((await invoke(["call"], directory)).stdout).version).toBe("1.0.0");
    const rebuilt = await invoke(["call"], directory, v1b.executable);
    expect(rebuilt.code).toBe(7);
    expect(JSON.parse(rebuilt.stdout).version).toBe("1.0.0-b");
    expect(await json(path.join(appOf(directory), MARKER))).toMatchObject({ build: v1b.build, version: "1.0.0" });
    expect(v1b.build).not.toBe(v1.build);
    expect(await siblings(appOf(directory))).toEqual([]);
  });

  it("refuses to update while the old version runs, without stopping it or damaging the installation", async () => {
    const directory = await home("busy");
    const holder = child(["hold"], directory);
    const lines = createInterface({ input: holder.stdout });
    expect((await once(lines, "line"))[0]).toBe("HOLDING");
    try {
      const blocked = await invoke(["call"], directory, v2.executable);
      expect(blocked.code).toBe(1);
      expect(JSON.parse(blocked.stdout).error.code).toBe("PORTABLE_UPDATE_BLOCKED");
      // Names the program behind the running command (here the test runner) as
      // people know it, in one sentence rather than a list.
      const message = JSON.parse(blocked.stdout).error.message;
      expect(message).toContain(await displayNameOf(process.execPath));
      expect(message).not.toMatch(/\n|•/u);
      expect(blocked.stderr).toMatch(/PORTABLE_UPDATE_BLOCKED/u);
      const mcp = await invoke(["mcp"], directory, v2.executable);
      expect(mcp.code).toBe(1);
      expect(mcp.stdout).toBe(""); // MCP stdout stays protocol-only.
      expect(mcp.stderr).toMatch(/PORTABLE_UPDATE_BLOCKED/u);
      expect(holder.exitCode).toBeNull();
      expect(await json(path.join(appOf(directory), MARKER))).toMatchObject({ build: v1.build });
      expect(await siblings(appOf(directory))).toEqual([]);
      expect((await invoke(["call"], directory)).code).toBe(7);
    } finally {
      lines.close();
      await kill(holder);
    }
    await until(async () => (await invoke(["call"], directory, v2.executable)).code === 7, "Update did not succeed after the old version exited.");
    expect(await json(path.join(appOf(directory), MARKER))).toMatchObject({ build: v2.build });
  });

  it("installs an in-app update although the App started it inside the program directory", async () => {
    const directory = await home("in-app");
    expect((await invoke(["call"], directory)).code).toBe(7);
    const previous = child(["hold"], directory);
    const lines = createInterface({ input: previous.stdout });
    expect((await once(lines, "line"))[0]).toBe("HOLDING");
    // The App's own working directory is the program directory, and a process
    // keeps its working directory from being renamed.
    const installer = spawn(v2.executable, ["--install-update", String(previous.pid)], {
      env: environment(directory), cwd: appOf(directory), shell: false, windowsHide: true, stdio: "ignore",
    });
    children.add(installer);
    installer.once("exit", () => children.delete(installer));
    const finished = once(installer, "exit");
    lines.close();
    await kill(previous);
    try {
      // A blocked update waits in a dialog instead of exiting.
      expect(await Promise.race([finished.then(([code]) => code), wait(30_000).then(() => "blocked")])).toBe(0);
    } finally {
      await kill(installer);
    }
    expect(await json(path.join(appOf(directory), MARKER))).toMatchObject({ build: v2.build, version: "1.0.1" });
    expect(await siblings(appOf(directory))).toEqual([]);
    await until(() => exists(environment(directory).PORTABLE_TEST_MARKER), "The updated App did not start.");
  });

  it("waits out a program that holds the directory only for a moment", async () => {
    const directory = await home("held");
    expect((await invoke(["call"], directory)).code).toBe(7);
    const scanner = spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command", "'HELD'; Start-Sleep -Seconds 2"], {
      cwd: appOf(directory), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    children.add(scanner);
    scanner.once("exit", () => children.delete(scanner));
    await once(scanner.stdout, "data");
    const updated = await invoke(["call"], directory, v2.executable);
    expect(updated.code).toBe(7);
    expect(JSON.parse(updated.stdout)).toMatchObject({ version: "1.0.1", cwd: root });
    expect(await siblings(appOf(directory))).toEqual([]);
  });

  it("serializes concurrent first starts and concurrent updates into one complete installation", async () => {
    const directory = await home("concurrent");
    const first = await Promise.all(Array.from({ length: 6 }, () => invoke(["call"], directory)));
    for (const result of first) {
      expect(result.code, result.stderr).toBe(7);
      expect(JSON.parse(result.stdout).version).toBe("1.0.0");
    }
    const updates = await Promise.all(Array.from({ length: 4 }, () => invoke(["call"], directory, v2.executable)));
    for (const result of updates) expect(JSON.parse(result.stdout).version).toBe("1.0.1");
    expect(await json(path.join(appOf(directory), MARKER))).toMatchObject({ build: v2.build });
    expect(await siblings(appOf(directory))).toEqual([]);
    expect((await readdir(directory)).sort()).toEqual(["app", "portable.json"]);
  });

  it("returns a clear error for an unusable recorded directory instead of writing elsewhere", async () => {
    const directory = await home("invalid-record");
    await mkdir(directory, { recursive: true });
    const custom = path.join(root, "custom", "SealSVN");
    await writeFile(path.join(directory, "portable.json"), JSON.stringify({ schemaVersion: 1, appDirectory: custom }));
    const missing = await invoke(["call"], directory);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout).error.code).toBe("PORTABLE_INSTALL_UNAVAILABLE");
    expect(await exists(custom)).toBe(false);
    expect(await exists(appOf(directory))).toBe(false);
    await mkdir(custom, { recursive: true });
    await writeFile(path.join(custom, "foreign.txt"), "user file");
    const foreign = await invoke(["call"], directory);
    expect(JSON.parse(foreign.stdout).error.code).toBe("PORTABLE_INSTALL_UNAVAILABLE");
    expect(await readdir(custom)).toEqual(["foreign.txt"]);
    // A corrupt record is a first run; a deleted default directory is recreated.
    await writeFile(path.join(directory, "portable.json"), "{not json");
    expect((await invoke(["call"], directory)).code).toBe(7);
    await rm(appOf(directory), { recursive: true });
    expect((await invoke(["call"], directory)).code).toBe(7);
    expect(await json(path.join(directory, "portable.json"))).toEqual({ schemaVersion: 1, appDirectory: appOf(directory) });
  });

  it("rejects path traversal in the payload without publishing anything", async () => {
    const directory = await home("malicious");
    const invalid = await invoke(["--help"], directory, rejected.executable);
    expect(invalid.code).toBe(1);
    expect(JSON.parse(invalid.stdout).error.code).toBe("PORTABLE_START_FAILED");
    expect(await exists(path.join(directory, "escaped.txt"))).toBe(false);
    expect(await exists(path.join(root, "homes", "escaped.txt"))).toBe(false);
    expect(await exists(path.join(directory, "portable.json"))).toBe(false);
    expect(await exists(directory) ? await readdir(directory) : []).toEqual([]);
  });

  it("uninstalls the program directory and record, keeps user state, and refuses while SealSVN runs", async () => {
    const directory = await home("uninstall");
    expect((await invoke(["call"], directory)).code).toBe(7);
    await writeFile(path.join(state, "draft.json"), "kept");
    const uninstaller = path.join(appOf(directory), UNINSTALLER);
    const uninstall = async (name) => {
      const report = path.join(root, `${name}.json`);
      await run(uninstaller, ["--quiet", "--report", report], { env: environment(directory), shell: false, windowsHide: true, timeout: 60_000 });
      await until(() => exists(report), "The uninstaller did not report.");
      return json(report);
    };
    const holder = child(["hold"], directory);
    const lines = createInterface({ input: holder.stdout });
    await once(lines, "line");
    try {
      const refused = await uninstall("uninstall-running");
      expect(refused).toMatchObject({ code: 3, outcome: "running" });
      expect(refused.message).toContain(await displayNameOf(process.execPath));
      expect(refused.message).not.toMatch(/\n|•/u);
      expect(await json(path.join(appOf(directory), MARKER))).toMatchObject({ build: v1.build });
      expect(await exists(path.join(directory, "portable.json"))).toBe(true);
    } finally {
      lines.close();
      await kill(holder);
    }
    // A killed process tree can linger briefly; the uninstaller correctly keeps
    // refusing (code 3) until nothing runs from the program directory.
    let removed, attempt = 0;
    await until(async () => (removed = await uninstall(`uninstall-done-${attempt++}`)).code !== 3, "SealSVN processes did not exit.");
    expect(removed).toMatchObject({ code: 0, outcome: "removed" });
    expect(await exists(appOf(directory))).toBe(false);
    expect(await exists(directory)).toBe(false); // the empty record home is removed too
    expect(await readFile(path.join(state, "draft.json"), "utf8")).toBe("kept");
    expect(await siblings(appOf(directory)).catch(() => [])).toEqual([]);
    await until(async () => (await readdir(temp)).length === 0, "The temporary uninstaller copy was not removed.");
  });
});
