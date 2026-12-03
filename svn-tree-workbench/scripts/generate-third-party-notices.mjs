import { createHash } from "node:crypto";
import {
  lstat,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const pluginRoot = path.resolve(path.dirname(scriptPath), "..");
const noticePath = path.join(pluginRoot, "THIRD_PARTY_NOTICES.md");
const licenseFilePattern = /^(?:licen[cs]e|copying|notice)(?:$|[._-])/iu;

const licenseOverrides = new Map([
  [
    "@nodable/entities@3.0.0",
    {
      path: path.join(
        pluginRoot,
        "scripts",
        "license-overrides",
        "@nodable-entities-3.0.0.LICENSE.txt",
      ),
      source: "https://github.com/nodable/val-parsers/blob/d2070d76a8ba07e6c7fa142caeb51ffd756e47eb/LICENSE",
    },
  ],
]);

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeText(value) {
  return value
    .replace(/\r\n?/gu, "\n")
    .replace(/[ \t]+$/gmu, "")
    .trimEnd();
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

function assertContainedPath(root, relativePath) {
  if (
    typeof relativePath !== "string"
    || relativePath.length === 0
    || path.isAbsolute(relativePath)
  ) {
    throw new Error(`Invalid package-lock path: ${String(relativePath)}`);
  }
  const resolved = path.resolve(root, relativePath);
  const relative = path.relative(root, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Package-lock path escapes its project root: ${relativePath}`);
  }
  return resolved;
}

function licenseExpression(metadata) {
  if (typeof metadata.license === "string" && metadata.license.trim()) {
    return metadata.license.trim();
  }
  if (
    metadata.license
    && typeof metadata.license === "object"
    && typeof metadata.license.type === "string"
    && metadata.license.type.trim()
  ) {
    return metadata.license.type.trim();
  }
  return "UNSPECIFIED";
}

async function readPackageLicenseDocuments(packageDirectory, identity, consumedOverrides) {
  const entries = (await readdir(packageDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && licenseFilePattern.test(entry.name))
    .sort((left, right) => compareText(left.name, right.name));

  if (entries.length > 0) {
    if (licenseOverrides.has(identity)) {
      throw new Error(
        `${identity} now ships a license file; remove and re-review its checked-in override.`,
      );
    }
    return Promise.all(entries.map(async (entry) => {
      const content = normalizeText(await readFile(path.join(packageDirectory, entry.name), "utf8"));
      if (!content) throw new Error(`${identity} has an empty ${entry.name}.`);
      return { content, label: entry.name };
    }));
  }

  const override = licenseOverrides.get(identity);
  if (!override) {
    throw new Error(`${identity} does not ship a LICENSE, COPYING, or NOTICE file.`);
  }
  consumedOverrides.add(identity);
  const overrideStat = await stat(override.path);
  if (!overrideStat.isFile() || overrideStat.size === 0) {
    throw new Error(`License override for ${identity} is missing or empty.`);
  }
  return [{
    content: normalizeText(await readFile(override.path, "utf8")),
    label: `checked-in upstream override (${override.source})`,
  }];
}

async function loadInstalledPackage(
  projectRoot,
  packagePath,
  lockEntry,
  source,
  consumedOverrides,
) {
  const packageDirectory = assertContainedPath(projectRoot, packagePath);
  const directoryStat = await lstat(packageDirectory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error(`Installed package path is not a regular directory: ${packageDirectory}`);
  }
  const metadata = await readJson(path.join(packageDirectory, "package.json"));
  if (
    typeof metadata.name !== "string"
    || typeof metadata.version !== "string"
    || metadata.version !== lockEntry.version
  ) {
    throw new Error(`Installed package metadata does not match the lockfile at ${packagePath}.`);
  }
  const identity = `${metadata.name}@${metadata.version}`;
  const documents = await readPackageLicenseDocuments(
    packageDirectory,
    identity,
    consumedOverrides,
  );
  return {
    identity,
    license: licenseExpression(metadata),
    source: `${source}:${packagePath.replaceAll("\\", "/")}`,
    documents,
  };
}

async function loadProductionPackages(projectRoot, source, consumedOverrides) {
  const lock = await readJson(path.join(projectRoot, "package-lock.json"));
  const packages = [];
  for (const [packagePath, entry] of Object.entries(lock.packages ?? {}).sort(
    ([left], [right]) => compareText(left, right),
  )) {
    if (
      packagePath === ""
      || entry.dev === true
      || !packagePath.split(/[\\/]/u).includes("node_modules")
    ) {
      continue;
    }
    packages.push(await loadInstalledPackage(
      projectRoot,
      packagePath,
      entry,
      source,
      consumedOverrides,
    ));
  }
  return { lock, packages };
}

function mergeDuplicatePackages(records) {
  const packages = new Map();
  for (const record of records) {
    const documentContents = record.documents.map((document) => document.content).sort(compareText);
    const existing = packages.get(record.identity);
    if (existing) {
      const existingContents = existing.documents
        .map((document) => document.content)
        .sort(compareText);
      if (
        existing.license !== record.license
        || JSON.stringify(existingContents) !== JSON.stringify(documentContents)
      ) {
        throw new Error(`Duplicate installed copies of ${record.identity} have different license metadata.`);
      }
      existing.sources.push(record.source);
      continue;
    }
    packages.set(record.identity, {
      ...record,
      sources: [record.source],
    });
  }
  return [...packages.values()].sort((left, right) =>
    compareText(left.identity, right.identity));
}

function groupLicenseDocuments(packages) {
  const groups = new Map();
  for (const packageRecord of packages) {
    for (const document of packageRecord.documents) {
      const hash = createHash("sha256").update(document.content).digest("hex");
      const group = groups.get(hash) ?? {
        content: document.content,
        hash,
        references: [],
      };
      group.references.push({
        identity: packageRecord.identity,
        label: document.label,
      });
      groups.set(hash, group);
    }
  }
  return [...groups.values()]
    .map((group) => ({
      ...group,
      references: group.references.sort((left, right) =>
        compareText(`${left.identity}\0${left.label}`, `${right.identity}\0${right.label}`)),
    }))
    .sort((left, right) => compareText(left.hash, right.hash));
}

function renderNotices(packages) {
  const groups = groupLicenseDocuments(packages);
  const lines = [
    "# Third-party notices",
    "",
    "<!-- Generated by scripts/generate-third-party-notices.mjs. Do not edit by hand. -->",
    "",
    "This file covers the runtime npm dependency closure from the root and UI lockfiles,",
    "plus Electron because the desktop package ships that devDependency as its runtime.",
    "Chromium's full notices remain in the Electron distribution file",
    "`LICENSES.chromium.html`, which desktop smoke verifies is present and non-empty.",
    "",
    `## Runtime packages (${packages.length})`,
    "",
  ];
  for (const packageRecord of packages) {
    lines.push(
      `- \`${packageRecord.identity}\` — license metadata: \`${packageRecord.license}\``,
    );
  }
  lines.push("", `## License texts (${groups.length})`, "");
  for (const group of groups) {
    lines.push(`### ${group.hash.slice(0, 12)}`, "", "Applies to:");
    for (const reference of group.references) {
      lines.push(`- \`${reference.identity}\` — ${reference.label}`);
    }
    if (group.content.includes("~~~~")) {
      throw new Error(`License text ${group.hash} contains the notice fence delimiter.`);
    }
    lines.push("", "~~~~text", group.content, "~~~~", "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export async function createThirdPartyNotices(root = pluginRoot) {
  const consumedOverrides = new Set();
  const rootResult = await loadProductionPackages(root, "root", consumedOverrides);
  const uiResult = await loadProductionPackages(
    path.join(root, "ui"),
    "ui",
    consumedOverrides,
  );
  const packageMetadata = await readJson(path.join(root, "package.json"));
  const electronEntry = rootResult.lock.packages?.["node_modules/electron"];
  const expectedElectronVersion = packageMetadata.devDependencies?.electron;
  if (
    !electronEntry
    || electronEntry.version !== expectedElectronVersion
    || electronEntry.dev !== true
  ) {
    throw new Error("Electron desktop runtime is not pinned consistently in package.json and package-lock.json.");
  }
  const electronRecord = await loadInstalledPackage(
    root,
    "node_modules/electron",
    electronEntry,
    "desktop",
    consumedOverrides,
  );
  for (const identity of licenseOverrides.keys()) {
    if (!consumedOverrides.has(identity)) {
      throw new Error(`License override for ${identity} was not consumed.`);
    }
  }
  const packages = mergeDuplicatePackages([
    ...rootResult.packages,
    ...uiResult.packages,
    electronRecord,
  ]);
  return {
    content: renderNotices(packages),
    packageIds: packages.map((packageRecord) => packageRecord.identity),
  };
}

async function run() {
  const mode = process.argv[2];
  if (!["--write", "--check"].includes(mode)) {
    throw new Error("Usage: node scripts/generate-third-party-notices.mjs --write|--check");
  }
  const generated = await createThirdPartyNotices();
  if (mode === "--write") {
    await writeFile(noticePath, generated.content, "utf8");
    process.stdout.write(
      `Generated THIRD_PARTY_NOTICES.md for ${generated.packageIds.length} runtime packages.\n`,
    );
    return;
  }
  const current = await readFile(noticePath, "utf8");
  if (current !== generated.content) {
    throw new Error(
      "THIRD_PARTY_NOTICES.md is stale. Run npm run notices:generate and review the result.",
    );
  }
  process.stdout.write(
    `THIRD_PARTY_NOTICES.md is current for ${generated.packageIds.length} runtime packages.\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  await run();
}
