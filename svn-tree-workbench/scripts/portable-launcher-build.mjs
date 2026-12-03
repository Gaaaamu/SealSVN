import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const LOCALES = ["zh-CN", "en-US"];
export const ASINVOKER_MANIFEST = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security></trustInfo></assembly>';

/** Launcher/uninstaller texts come from the shipped catalogs (`native.portable`). */
export async function portableStrings(projectRoot) {
  const catalogs = {};
  for (const locale of LOCALES) {
    const catalog = JSON.parse(await readFile(path.join(projectRoot, "locales", `${locale}.json`), "utf8"));
    const messages = catalog.native?.portable;
    if (!messages || typeof messages !== "object") throw new Error(`Missing native.portable messages in ${locale}.`);
    catalogs[locale] = messages;
  }
  return catalogs;
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Compiles the GUI-subsystem portable launcher around an App ZIP. The build id
 * (version + payload hash) decides whether an installed program directory is
 * current; a different payload with the same version still updates in place.
 */
export async function compilePortableLauncher({
  projectRoot, payload, version, target, workDirectory, icon, manifest, assemblyInfo, optimize = true,
  windows = process.env.SystemRoot ?? "C:/Windows",
}) {
  if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error("Portable version must be a plain semantic version.");
  const compiler = path.join(windows, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  const native = path.join(projectRoot, "desktop/native");
  const strings = path.join(workDirectory, "portable-strings.json");
  const build = path.join(workDirectory, "portable-build.txt");
  const uninstaller = path.join(workDirectory, "uninstaller.exe");
  // "Uninstall SealSVN.exe" would otherwise trigger Windows installer
  // detection and request elevation; both executables run as the invoker.
  if (!manifest) {
    manifest = path.join(workDirectory, "portable.manifest");
    await writeFile(manifest, ASINVOKER_MANIFEST);
  }
  await writeFile(strings, JSON.stringify(await portableStrings(projectRoot)));
  await writeFile(build, `${version}+${await sha256(payload)}`);
  const common = [
    "/nologo", "/target:winexe", "/platform:x64", ...(optimize ? ["/optimize+"] : []),
    "/reference:System.IO.Compression.dll", "/reference:System.Web.Extensions.dll",
    "/reference:System.Windows.Forms.dll", "/reference:System.Drawing.dll",
    ...(icon ? [`/win32icon:${icon}`] : []), ...(manifest ? [`/win32manifest:${manifest}`] : []),
    `/resource:${strings},SealSvnPortableStrings`,
  ];
  const options = { shell: false, windowsHide: true, timeout: 180_000 };
  await run(compiler, [...common, `/out:${uninstaller}`, ...(assemblyInfo ? [assemblyInfo] : []),
    path.join(native, "PortableUninstaller.cs"), path.join(native, "PortableInstall.cs")], options);
  await run(compiler, [...common, `/out:${target}`,
    `/resource:${payload},SealSvnPortableApp`, `/resource:${build},SealSvnPortableBuild`, `/resource:${uninstaller},SealSvnPortableUninstaller`,
    ...(assemblyInfo ? [assemblyInfo] : []),
    path.join(native, "PortableLauncher.cs"), path.join(native, "PortableInstall.cs"), path.join(native, "PortableDialogs.cs")], options);
  return { target, build: await readFile(build, "utf8") };
}
