import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { renderDesktopArtifactName } from "./desktop-artifact.mjs";
import { compilePortableLauncher } from "./portable-launcher-build.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const run = promisify(execFile);

export async function packagePortable(projectRoot = root) {
  const metadata = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
  if (!/^\d+\.\d+\.\d+$/u.test(metadata.version)) throw new Error("Portable version must be a plain semantic version.");
  const release = path.resolve(projectRoot, metadata.build.directories.output);
  const source = path.join(release, "win-unpacked");
  const target = path.join(release, renderDesktopArtifactName(metadata.build.artifactName, metadata.version));
  await mkdir(release, { recursive: true });
  const temporary = await mkdtemp(path.join(release, ".portable-build-"));
  const payload = path.join(temporary, "app.zip");
  const windows = process.env.SystemRoot ?? "C:/Windows";
  try {
    await run(path.join(windows, "System32/WindowsPowerShell/v1.0/powershell.exe"), [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
      path.join(projectRoot, "scripts/package-app-directory.ps1"), "-SourcePath", source, "-DestinationPath", payload,
    ], { shell: false, windowsHide: true, timeout: 180_000 });
    const information = path.join(temporary, "AssemblyInfo.cs");
    const label = JSON.stringify(metadata.build.productName);
    await writeFile(information, `\uFEFFusing System.Reflection;\n[assembly: AssemblyTitle(${label})]\n[assembly: AssemblyDescription(${label})]\n[assembly: AssemblyProduct(${label})]\n[assembly: AssemblyVersion("${metadata.version}.0")]\n[assembly: AssemblyFileVersion("${metadata.version}.0")]\n`);
    await compilePortableLauncher({
      projectRoot, payload, version: metadata.version, target, workDirectory: temporary,
      icon: path.join(projectRoot, "desktop/resources/icon.ico"), assemblyInfo: information, windows,
    });
    return target;
  } finally {
    if (path.dirname(temporary) !== release || !path.basename(temporary).startsWith(".portable-build-")) throw new Error("Invalid portable build cleanup path.");
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.stdout.write(`Portable GUI/CLI package ready: ${await packagePortable()}\n`);
}
