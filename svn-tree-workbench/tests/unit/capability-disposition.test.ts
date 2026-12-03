import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CAPABILITY_DISPOSITIONS,
  READ_ONLY_CAPABILITIES,
  WRITE_OPERATION_AUDIT,
  capabilityDisposition,
  type AuditedWriteKind,
} from "../../server/src/write-operation-audit.js";

// The SVN layer is the service plus the per-operation modules it dispatches to.
async function svnLayerSource(): Promise<string> {
  const operations = (await readdir(path.resolve("server/src/operations")))
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => `server/src/operations/${name}`);
  const parts = await Promise.all(["server/src/svn-service.ts", ...operations].map(source));
  return parts.join("\n");
}

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

describe("capability disposition and external tool boundary", () => {
  it("states the fate of every registered write capability", () => {
    const kinds = Object.keys(WRITE_OPERATION_AUDIT).sort();
    expect(Object.keys(CAPABILITY_DISPOSITIONS).sort()).toEqual(kinds);
    for (const kind of kinds as AuditedWriteKind[]) {
      const record = capabilityDisposition(kind);
      expect(["preserved", "migrated", "deferred"], kind).toContain(record.disposition);
      // A disposition without a reason is exactly the unverifiable claim this
      // table exists to prevent.
      expect(record.note.length, kind).toBeGreaterThanOrEqual(20);
    }
  });

  it("defers nothing, and says where the migrated capabilities went", () => {
    const entries = Object.entries(CAPABILITY_DISPOSITIONS);
    // Nothing is deferred in this release: if that ever changes, this assertion
    // is the place the decision has to be recorded and reviewed.
    expect(entries.filter(([, record]) => record.disposition === "deferred")).toEqual([]);
    const migrated = entries.filter(([, record]) => record.disposition === "migrated").map(([kind]) => kind);
    expect(migrated.sort()).toEqual([
      "add", "commit", "lock", "move", "rename", "resolve", "revert", "unlock", "update",
    ]);
    // Every migrated capability names a user-facing path in its note.
    for (const kind of migrated) {
      expect(capabilityDisposition(kind as AuditedWriteKind).note, kind).toMatch(/menu|composer|dialog|picker|editor|page|toolbar|inventory/u);
    }
  });

  it("keeps the read-only surfaces out of the write registry and named in the table", () => {
    // A read-only capability cannot appear as a write entry; it has to be listed
    // separately so "the matrix is exhaustive" covers reads too.
    expect(READ_ONLY_CAPABILITIES.length).toBeGreaterThanOrEqual(9);
    for (const surface of READ_ONLY_CAPABILITIES) {
      expect(surface.trim()).not.toBe("");
    }
    expect(READ_ONLY_CAPABILITIES.join("\n")).toContain("Manual Diff panel");
    expect(Object.keys(WRITE_OPERATION_AUDIT)).not.toContain("blame");
    expect(Object.keys(WRITE_OPERATION_AUDIT)).not.toContain("diff");
  });

  it("offers no arbitrary shell entry point", async () => {
    const [runner, picker, icons, encoding, service] = await Promise.all([
      source("server/src/automation-runner.ts"),
      source("server/src/script-picker.ts"),
      source("server/src/file-icons.ts"),
      source("server/src/windows-encoding.ts"),
      svnLayerSource(),
    ]);

    // Every spawn names a fixed, trusted executable and passes an argument
    // array with shell disabled. There is no API that takes a command line.
    for (const [name, text] of [["automation-runner", runner], ["script-picker", picker], ["file-icons", icons]] as const) {
      for (const match of text.matchAll(/spawn\(([\s\S]{0,120})/gu)) {
        expect(match[1], `${name} must not spawn through a shell`).not.toMatch(/shell:\s*true/u);
      }
    }
    expect(runner).toContain("windowsPowerShellExecutable()");
    // The helper invocations show the fixed flag set every child process gets;
    // the script runner builds the same one for a registered script.
    expect(picker).toContain('"-ExecutionPolicy",');
    expect(picker).toContain('"Bypass",');
    expect(icons).toContain('"-NonInteractive"');
    expect(encoding).toContain("spawnSync");
    // The SVN layer runs the resolved svn executable only, through its runner.
    expect(service).not.toMatch(/execFile\(\s*["'`]/u);
  });

  it("runs a registered script only when the user starts it", async () => {
    const [runner, app, update] = await Promise.all([
      source("server/src/automation-runner.ts"),
      source("ui/src/App.tsx"),
      source("server/src/svn-service.ts"),
    ]);

    // A script has to be registered with an absolute path and a known
    // extension, and the editor is the platform's notepad, not a shell.
    expect(runner).toContain("if (!path.isAbsolute(scriptPath)) throw new AutomationRunnerError");
    expect(runner).toContain("AUTOMATION_SCRIPT_EXTENSIONS as readonly string[]).includes(path.extname(scriptPath).toLowerCase())");
    expect(runner).toContain('windowsSystem32Executable("notepad.exe")');
    expect(runner).toContain("shell: false");
    // The only script entry point is the launcher's explicit Run.
    const runSites = app.match(/runAutomationScript\(/gu) ?? [];
    expect(runSites.length).toBeGreaterThan(0);
    // Update never starts a script: the SVN update path does not reach the
    // automation runner at all.
    expect(update).not.toContain("automationRunner");
    expect(update).not.toContain("runAutomationScript");
  });

  it("re-checks the working copy after an external tool returns", async () => {
    const [runner, app] = await Promise.all([
      source("server/src/automation-runner.ts"),
      source("ui/src/hooks/useOperationJobCoordinator.ts"),
    ]);

    // Registration and editing are windowed tools, so the workbench re-reads the
    // working copy when the job they produce settles rather than trusting them.
    expect(runner).toContain("async openForEditing(scriptPath: string): Promise<void>");
    expect(app).toContain("postflight");
  });
});
