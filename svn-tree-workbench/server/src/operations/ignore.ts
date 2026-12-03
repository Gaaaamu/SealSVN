import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ignorePreconditionHash } from "../operation-preconditions.js";
import { toRelativeDisplayPath, toSvnPathArgument } from "../path-security.js";
import { MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES } from "../status-limits.js";
import { SvnCommandError } from "../svn-runner.js";
import type { OperationPreview, StatusItem, StatusSnapshot } from "../types.js";
import { parsePathInfoXml } from "../xml.js";
import type {
  IgnoreGroup,
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import { quietExecution, runnerOptions, selectionHash, type SvnExecutionOptions } from "./shared.js";

/** SVN Ignore: appends reviewed patterns to `svn:ignore` on versioned parents. */

export async function previewIgnore(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"ignore">,
  snapshot: StatusSnapshot,
  resolved: { paths: string[]; absolutePaths: string[] },
  items: StatusItem[],
  execution: SvnExecutionOptions = {},
): Promise<OperationPreview> {
  const invalid = items.filter((item) => item.itemStatus !== "unversioned");
  if (invalid.length) throw new Error(`Only unversioned paths can be ignored: ${invalid.map((item) => item.path).join(", ")}`);
  const groups = new Map<string, { parentDisplayPath: string; patterns: Set<string>; currentValue: string }>();
  for (const item of items) {
    const parentPath = path.dirname(item.absolutePath);
    const parentResult = await ctx.runner.run(
      ["info", "--xml", "--non-interactive", "--", toSvnPathArgument(parentPath)],
      {
        cwd: snapshot.info.scopePath,
        timeoutMs: 30_000,
        maxOutputBytes: MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES,
        ...(execution.signal ? { signal: execution.signal } : {}),
      },
    );
    const parentInfo = parsePathInfoXml(parentResult.stdout);
    if (parentInfo.kind !== "dir" || parentInfo.repositoryUuid !== snapshot.info.repositoryUuid) {
      throw new Error(`Ignore parent is not a versioned directory: ${item.path}`);
    }
    const pattern = request.mode === "extension"
      ? (() => {
          if (item.isDirectory) throw new Error(`Extension ignore is not available for directories: ${item.path}`);
          const extension = path.extname(item.name);
          if (!extension) throw new Error(`Path has no extension to ignore: ${item.path}`);
          return `*${extension}`;
        })()
      : item.name;
    if (request.mode === "exact" && (/[*?\[\]]/.test(pattern) || pattern.startsWith("#"))) {
      throw new Error(`Exact ignore cannot safely represent SVN glob characters in: ${item.path}`);
    }
    let group = groups.get(parentPath);
    if (!group) {
      group = {
        parentDisplayPath: toRelativeDisplayPath(snapshot.info.scopePath, parentPath),
        patterns: new Set(),
        currentValue: await readIgnoreProperty(ctx, parentPath, snapshot.info.scopePath, execution),
      };
      groups.set(parentPath, group);
    }
    group.patterns.add(pattern);
  }
  const ignoreGroups: IgnoreGroup[] = [...groups.entries()].map(([parentPath, group]) => {
    const existing = group.currentValue.split(/\r?\n/).filter(Boolean);
    const patterns = [...group.patterns].filter((pattern) => !existing.includes(pattern));
    if (!patterns.length) throw new Error(`Selected paths are already covered by svn:ignore under ${group.parentDisplayPath}.`);
    const nextValue = `${[...existing, ...patterns].join("\n")}\n`;
    return { parentPath, parentDisplayPath: group.parentDisplayPath, currentValue: group.currentValue, nextValue, patterns };
  });
  const preconditionHash = ignorePreconditionHash(await selectionHash(items), ignoreGroups);
  const stored: StoredOperationPreview = {
    ...common,
    kind: "ignore",
    scopePath: snapshot.info.scopePath,
    request,
    preconditionHash,
    ignoreGroups,
    title: "Confirm SVN Ignore",
    description: "Appends patterns to svn:ignore on the listed versioned parent directories.",
    paths: resolved.paths,
    details: ignoreGroups.map((group) => ({ label: group.parentDisplayPath, value: group.patterns.join(", "), tone: request.mode === "extension" ? "warning" : "default" })),
    warnings: request.mode === "extension" ? ["Extension patterns may hide additional unversioned files in the same directories."] : [],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeIgnore(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  snapshot: StatusSnapshot,
  items: StatusItem[],
  execution: SvnExecutionOptions,
) {
  if (!preview.ignoreGroups) throw new Error("Ignore preview is incomplete.");
  const currentProperties = await Promise.all(
    preview.ignoreGroups.map(async (group) => ({
      parentPath: group.parentPath,
      currentValue: await readIgnoreProperty(ctx, group.parentPath, snapshot.info.scopePath, quietExecution(execution)),
    })),
  );
  const currentHash = ignorePreconditionHash(await selectionHash(items), currentProperties);
  if (currentHash !== preview.preconditionHash) throw new Error("Selected paths or svn:ignore properties changed after preview; Ignore was cancelled.");
  const output: string[] = [];
  for (const group of preview.ignoreGroups) {
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "svn-tree-workbench-ignore-"));
    try {
      const propertyFile = path.join(temporaryDirectory, "ignore.txt");
      await writeFile(propertyFile, group.nextValue, "utf8");
      execution.onProgress?.({ phase: "ignore", message: "Updating svn:ignore on the approved parent directories." });
      const result = await ctx.runner.run(
        ["propset", "svn:ignore", "--file", propertyFile, "--encoding", "UTF-8", "--depth", "empty", "--non-interactive", "--", toSvnPathArgument(group.parentPath)],
        runnerOptions(execution, { cwd: snapshot.info.scopePath, timeoutMs: 60_000, outputEncoding: "native" }),
      );
      if (result.stdout.trim()) output.push(result.stdout.trim());
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  }
  return { kind: "ignore" as const, paths: preview.paths, output: output.join(os.EOL) };
}

async function readIgnoreProperty(
  ctx: OperationContext,
  parentPath: string,
  cwd: string,
  execution: SvnExecutionOptions = {},
): Promise<string> {
  try {
    const result = await ctx.runner.run(
      ["propget", "svn:ignore", "--no-newline", "--non-interactive", "--", toSvnPathArgument(parentPath)],
      runnerOptions(quietExecution(execution), { cwd, timeoutMs: 30_000 }),
    );
    return result.stdout;
  } catch (error) {
    if (error instanceof SvnCommandError && /W200017|E200000|property.*not found|does not exist/i.test(error.stderr || error.message)) {
      return "";
    }
    throw error;
  }
}
