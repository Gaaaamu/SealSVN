import { resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { access, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import packageMetadata from "../package.json" with { type: "json" };
import {
  requireDesktopArtifact,
  requireNonEmptyArtifact,
} from "./desktop-artifact.mjs";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const releaseDir = resolve(pluginRoot, "release");
const executable = await requireDesktopArtifact(releaseDir, packageMetadata);
await Promise.all([
  requireNonEmptyArtifact(
    resolve(releaseDir, "win-unpacked", "LICENSE.electron.txt"),
    "Electron license",
  ),
  requireNonEmptyArtifact(
    resolve(releaseDir, "win-unpacked", "LICENSES.chromium.html"),
    "Chromium notices",
  ),
]);

const smokeState = await mkdtemp(resolve(tmpdir(), "sealsvn-package-smoke-"));
const reportPath = resolve(smokeState, "desktop-smoke.json");
// Isolated location record and %TEMP%: the smoke installs into its own program
// directory and must not leave any extraction in the temporary directory.
const portableHome = resolve(smokeState, "portable-home");
const temporary = resolve(smokeState, "temp");
await mkdir(temporary);
try { await new Promise((resolvePromise, rejectPromise) => {
  const child = spawn(executable, ["--desktop-smoke"], {
    shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, SVN_TREE_WORKBENCH_STATE_DIR: smokeState,
      SVN_TREE_WORKBENCH_DESKTOP_SMOKE_REPORT: reportPath,
      SEALSVN_PORTABLE_HOME: portableHome, TEMP: temporary, TMP: temporary },
  });
  let stdout = "";
  let stderr = "";
  const timeout = setTimeout(() => {
    child.kill();
    rejectPromise(new Error("Desktop EXE smoke test timed out."));
  }, 90_000);
  child.stdout.on("data", (chunk) => { stdout += Buffer.from(chunk).toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += Buffer.from(chunk).toString("utf8"); });
  child.once("error", (error) => {
    clearTimeout(timeout);
    rejectPromise(error);
  });
  child.once("close", async (code) => {
    clearTimeout(timeout);
    // Windows GUI executables do not reliably forward stdout, including when
    // the Electron main process completes the hidden smoke path successfully.
    // A non-zero exit remains the explicit failure contract for that path.
    const report = await readFile(reportPath, "utf8").then(JSON.parse).catch(() => undefined);
    if (code === 0 && report?.passed === true) resolvePromise(undefined);
    else rejectPromise(new Error(`Desktop EXE smoke failed (code ${code ?? "unknown"}). ${report?.message ?? stderr.trim()}`));
  });
});
  await access(resolve(portableHome, "app", "SealSVN.exe"));
  await access(resolve(portableHome, "app", "Uninstall SealSVN.exe"));
  const leftovers = (await readdir(temporary)).filter((name) => name.startsWith("sealsvn-portable-"));
  if (leftovers.length) throw new Error(`Portable left temporary extraction directories: ${leftovers.join(", ")}`);
} finally {
  await rm(smokeState, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}

process.stdout.write(`Desktop portable EXE smoke passed: ${executable}\n`);
