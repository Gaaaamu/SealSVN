import { execFile, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import electron from "electron";
import { createIsolatedSvnBenchmarkFixture } from "./release-benchmark-fixtures.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), "..");
const failureDirectory = path.join(root, ".qa", "e2e");
const execFileAsync = promisify(execFile);

async function createIncomingUpdate(fixture) {
  const writer = path.join(fixture.root, "desktop-remote-writer");
  const repositoryUrl = `${pathToFileURL(fixture.primaryRepository).href}/trunk`;
  await execFileAsync("svn", ["checkout", repositoryUrl, writer, "--non-interactive"], {
    cwd: fixture.root,
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
  const changedIndexes = Array.from({ length: 64 }, (_, index) => index + 20);
  await Promise.all(changedIndexes.map((index) => writeFile(
    path.join(writer, "src", `ordinary-${String(index).padStart(3, "0")}.txt`),
    `desktop e2e incoming update ${index}\n`,
    "utf8",
  )));
  await execFileAsync("svn", ["commit", writer, "-m", "Create desktop E2E incoming update", "--non-interactive"], {
    cwd: fixture.root,
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });
}

function runElectron(argumentsList, environment) {
  return new Promise((resolve, reject) => {
    const child = spawn(electron, argumentsList, {
      cwd: root,
      env: environment,
      shell: false,
      windowsHide: !environment.SVN_TREE_WORKBENCH_DESKTOP_E2E_SCREENSHOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`Electron E2E timed out. ${output}`));
    }, 45_000);
    const capture = (chunk) => {
      output = `${output}${Buffer.from(chunk).toString("utf8")}`.slice(-16_384);
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (code === 0 && output.includes("desktop E2E passed")) resolve(output);
      else reject(new Error(`Electron E2E failed (code ${code ?? "unknown"}). ${output}`));
    });
  });
}

export async function runElectronE2e() {
  const fixture = await createIsolatedSvnBenchmarkFixture({ svn: "svn", svnadmin: "svnadmin" });
  try {
    const stateDirectory = path.join(fixture.root, "workbench-state");
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(path.join(stateDirectory, "ui-preferences.locale.json"), '"zh-CN"\n', "utf8");
    await createIncomingUpdate(fixture);
    const changedFile = path.join(fixture.workingCopy, "src", "ordinary-000.txt");
    await writeFile(changedFile, "electron e2e local modification\n", "utf8");
    const unversionedDocs = path.join(fixture.workingCopy, "audio-docs");
    await mkdir(path.join(unversionedDocs, "guides"), { recursive: true });
    await writeFile(path.join(unversionedDocs, "README.md"), "electron e2e audio documentation\n", "utf8");
    await writeFile(path.join(unversionedDocs, "guides", "mix.md"), "electron e2e mix guide\n", "utf8");
    if (process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_CHANGES_PREPARED_SCREENSHOT) {
      const addedDirectory = path.join(fixture.workingCopy, "new-source");
      await mkdir(addedDirectory, { recursive: true });
      await writeFile(path.join(addedDirectory, "added-child.txt"), "scheduled child\n", "utf8");
      await execFileAsync("svn", ["add", addedDirectory, "--non-interactive"], {
        cwd: fixture.workingCopy,
        shell: false,
        windowsHide: true,
        encoding: "utf8",
      });
    }
    if (process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_OVERSIZED_SCREENSHOT) {
      const oversizedDirectory = path.join(fixture.workingCopy, "oversized-generated");
      await mkdir(oversizedDirectory, { recursive: true });
      for (let start = 0; start < 10_100; start += 500) {
        await Promise.all(Array.from({ length: Math.min(500, 10_100 - start) }, (_, offset) => writeFile(
          path.join(oversizedDirectory, `generated-${String(start + offset).padStart(5, "0")}.tmp`),
          "generated fixture\n",
          "utf8",
        )));
      }
    }
    return await runElectron([path.join(root, "desktop", "dist", "main.mjs"), "--desktop-e2e"], {
      ...process.env,
      SVN_TREE_WORKBENCH_DESKTOP_E2E_SCOPE: fixture.workingCopy,
      SVN_TREE_WORKBENCH_DESKTOP_E2E_FAILURE_SCREENSHOT: path.join(failureDirectory, "electron-e2e-failure.png"),
      SVN_TREE_WORKBENCH_DESKTOP_E2E_DRAFT_SCREENSHOT: path.join(failureDirectory, "desktop-unsynced-message.png"),
      SVN_TREE_WORKBENCH_STATE_DIR: stateDirectory,
    });
  } catch (error) {
    await mkdir(failureDirectory, { recursive: true });
    await writeFile(
      path.join(failureDirectory, "electron-e2e-failure.txt"),
      `${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
      "utf8",
    );
    throw error;
  } finally {
    await fixture.cleanup();
  }
}

if (path.resolve(process.argv[1] ?? "") === scriptPath) {
  runElectronE2e()
    .then(() => process.stdout.write("Electron E2E passed with an isolated SVN working copy.\n"))
    .catch((error) => {
      process.stderr.write(`Electron E2E failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
