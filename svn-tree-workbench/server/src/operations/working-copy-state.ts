import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { resolvePathWithin, toRelativeDisplayPath, toSvnPathArgument } from "../path-security.js";
import type { StatusItem, WorkingCopyInfo } from "../types.js";
import { parseStatusXml } from "../xml.js";
import type { OperationContext } from "./context.js";
import {
  chunkCommandPaths,
  cleanRelativePaths,
  hashFile,
  nativePathsEqual,
  quietExecution,
  runnerOptions,
  selectionHash,
  statusRunnerOptions,
  type SvnExecutionOptions,
} from "./shared.js";

/**
 * Working-copy state shared by several operations: exact path resolution under
 * the read-only policy, and the fingerprints that bind a preview to the local
 * state it was reviewed against.
 */

export async function resolveOperationPaths(ctx: OperationContext, info: WorkingCopyInfo, pathsInput: readonly string[]) {
  const paths = cleanRelativePaths(pathsInput);
  const absolutePaths = await Promise.all(
    paths.map((itemPath) => resolvePathWithin(itemPath, info.scopePath, info.workingCopyRoot)),
  );
  ctx.assertWriteAllowed(info, absolutePaths);
  return { paths, absolutePaths };
}

export function assertSameWorkingCopy(primary: WorkingCopyInfo, target: WorkingCopyInfo, label: string): void {
  if (
    primary.repositoryUuid !== target.repositoryUuid ||
    !nativePathsEqual(primary.workingCopyRoot, target.workingCopyRoot)
  ) {
    throw new Error(`${label} belongs to a different working copy or SVN external.`);
  }
}

export async function localStructureFingerprint(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  absolutePaths: readonly string[],
  execution: SvnExecutionOptions = {},
): Promise<string> {
  const states = [];
  for (const absolutePath of absolutePaths) {
    const owner = await ctx.info(absolutePath, execution.signal);
    assertSameWorkingCopy(info, owner, `Path ${toRelativeDisplayPath(info.scopePath, absolutePath)}`);
    // A versioned path deleted outside SVN is "missing": SVN Delete is how it
    // gets scheduled, so record its absence instead of failing.
    const details = await lstat(absolutePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    const statusResult = await ctx.runner.run(
      [
        "status",
        "--xml",
        "--verbose",
        "--ignore-externals",
        "--depth",
        "infinity",
        "--non-interactive",
        "--",
        toSvnPathArgument(absolutePath),
      ],
      statusRunnerOptions(quietExecution(execution), { cwd: info.scopePath, timeoutMs: 90_000 }),
    );
    const structureStatus = await parseStatusXml(statusResult.stdout, owner);
    states.push({
      absolutePath,
      repositoryUrl: owner.repositoryUrl,
      repositoryUuid: owner.repositoryUuid,
      workingCopyRoot: owner.workingCopyRoot,
      revision: owner.revision,
      kind: !details ? "missing" : details.isDirectory() ? "dir" : details.isFile() ? "file" : "other",
      size: details?.size ?? 0,
      ...(details?.isFile() ? { contentHash: await hashFile(absolutePath) } : {}),
      statusHash: structureStatus.hash,
      changedContentHash: await selectionHash(structureStatus.items),
    });
  }
  return createHash("sha256").update(JSON.stringify(states)).digest("hex");
}

export async function selectionStateHash(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  items: readonly StatusItem[],
  execution: SvnExecutionOptions = {},
): Promise<string> {
  const contentState = await selectionHash(items);
  const versionedPaths = items.filter((item) => item.isVersioned).map((item) => item.absolutePath);
  const propertyState: string[] = [];
  for (const chunk of chunkCommandPaths(versionedPaths)) {
    const result = await ctx.runner.run(
      ["diff", "--properties-only", "--depth", "empty", "--non-interactive", "--", ...chunk.map(toSvnPathArgument)],
      runnerOptions(quietExecution(execution), { cwd: info.scopePath, timeoutMs: 90_000, outputEncoding: "native" }),
    );
    propertyState.push(result.stdout);
  }
  return createHash("sha256").update(`${contentState}\0${propertyState.join("\0")}`).digest("hex");
}
