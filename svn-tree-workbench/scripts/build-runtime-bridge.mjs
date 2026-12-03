import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await mkdir(resolve(root, "server/dist"), { recursive: true });
const source = resolve(root, "desktop/native/RuntimeBridge.cs");
const target = resolve(root, "server/dist/runtime-bridge.exe");
const receipt = resolve(root, "server/dist/runtime-bridge.build.json");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sourceSha256 = digest(await readFile(source));
const previous = await readFile(receipt, "utf8").then(JSON.parse).catch(() => undefined);
const existingSha256 = await readFile(target).then(digest).catch(() => undefined);
if (previous?.sourceSha256 !== sourceSha256 || previous?.sha256 !== existingSha256) {
const compiler = resolve(process.env.WINDIR ?? "C:/Windows", "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
const { stdout } = await promisify(execFile)(compiler, [
  "/nologo", "/target:exe", "/platform:anycpu", "/optimize+",
  `/out:${target}`, source,
], { windowsHide: true, shell: false });
if (stdout.trim()) process.stdout.write(stdout);
await writeFile(receipt, `${JSON.stringify({ sourceSha256, sha256: digest(await readFile(target)) }, null, 2)}\n`);
}
