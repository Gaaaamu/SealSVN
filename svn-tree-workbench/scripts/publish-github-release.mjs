// Upload the packaged portable as a GitHub Release of the repository named by
// package.json "repository" (tag v<version> on its default branch), then delete
// every other release so only the newest stays. Tags are kept.
// Installed copies read latest.json (version, size, SHA-256) from the newest
// release and update in place from the asset named exactly
// SealSVN-<version>-portable.exe. Up to 0.8.58 they read GitHub's own digest
// instead, so the two must agree before older releases are removed.
// Needs the GitHub CLI (gh) signed in. The release commit must already be
// pushed so the tag lands on the released code.
//
//   npm run release:github -- --note "Fix X" --note "Add Y"
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

export function parseGithubReleaseArguments(argv) {
  const notes = [];
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    const value = argv[index + 1];
    if (name !== "--note") throw new Error(`Unknown option: ${name}`);
    if (value === undefined) throw new Error("--note needs a value.");
    notes.push(value);
    index += 1;
  }
  return { notes };
}

export function releaseNotes(version, notes) {
  return notes.length ? notes.map((note) => `- ${note}`).join("\n") : `SealSVN ${version}`;
}

/** "github:owner/name" or a GitHub URL → "owner/name". */
export function githubRepository(repository) {
  const value = typeof repository === "string" ? repository : repository?.url;
  const match = /^(?:github:|(?:git\+)?https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/u.exec(value ?? "");
  if (!match) throw new Error('package.json needs "repository": "github:owner/name" for the public repository.');
  return match[1];
}

/** What installed copies read as latest.json; the name and fields are a contract with them. */
export async function releaseManifest(version, asset) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(asset)) hash.update(chunk);
  return { version, size: (await stat(asset)).size, sha256: hash.digest("hex") };
}

/** GitHub's digest of the uploaded portable. */
export function portableDigest(release, name) {
  const asset = release?.assets?.find((candidate) => candidate?.name === name);
  return typeof asset?.digest === "string" && /^sha256:[0-9a-f]{64}$/iu.test(asset.digest) ? asset.digest : undefined;
}

/** Releases to delete after publishing `tag`: every other one. */
export function staleReleaseTags(releases, tag) {
  return releases.map((release) => release.tagName).filter((name) => name && name !== tag);
}

function run(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8");
      const err = Buffer.concat(stderr).toString("utf8").trim();
      if (code === 0) resolve(out);
      else reject(new Error(`${command} ${args[0]} failed (${code}): ${err || out.trim()}`));
    });
  });
}

export async function publishGithubRelease(argv, root = projectRoot, exec = run) {
  const { notes } = parseGithubReleaseArguments(argv);
  const { version, repository } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const repo = githubRepository(repository);
  const assetName = `SealSVN-${version}-portable.exe`;
  const asset = path.join(root, "release", assetName);
  if (!(await stat(asset).catch(() => undefined))?.isFile()) {
    throw new Error(`Portable not found: ${asset}. Run npm run package:desktop first.`);
  }
  if ((await exec("git", ["status", "--porcelain", "--untracked-files=no"], root)).trim()) {
    throw new Error("Commit the release first: tracked files have uncommitted changes.");
  }
  const tag = `v${version}`;
  const manifest = await releaseManifest(version, asset);
  const manifestFile = path.join(root, "release", "latest.json");
  await writeFile(manifestFile, `${JSON.stringify(manifest)}\n`);
  try {
    // gh publishes only after both uploads finished, so no copy sees half a release.
    await exec("gh", [
      "release", "create", tag, asset, manifestFile, "--repo", repo,
      "--title", `SealSVN ${version}`, "--notes", releaseNotes(version, notes), "--latest",
    ], root);
  } finally {
    await rm(manifestFile, { force: true });
  }
  const published = JSON.parse(await exec("gh", ["api", `repos/${repo}/releases/tags/${tag}`], root));
  if (portableDigest(published, assetName) !== `sha256:${manifest.sha256}`) {
    throw new Error(`${tag} was published, but GitHub's SHA-256 digest for ${assetName} does not match the local file; installed copies will not update from it. Older releases were kept.`);
  }
  const releases = JSON.parse(await exec("gh", ["release", "list", "--repo", repo, "--limit", "100", "--json", "tagName"], root));
  const removed = staleReleaseTags(releases, tag);
  for (const name of removed) await exec("gh", ["release", "delete", name, "--repo", repo, "--yes"], root);
  return { tag, repo, asset, removed };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  publishGithubRelease(process.argv.slice(2)).then(({ tag, repo, removed }) => {
    process.stdout.write(`GitHub release ${tag} published to ${repo}.\n`);
    if (removed.length) process.stdout.write(`Removed older releases: ${removed.join(", ")}\n`);
  }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
