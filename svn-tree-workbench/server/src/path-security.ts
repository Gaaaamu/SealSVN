import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";

function hasAmbiguousTargetFileCharacters(value: string): boolean {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

export function isWindowsPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = path.win32.resolve(root).toLocaleLowerCase("en-US");
  const normalizedCandidate = path.win32.resolve(candidate).toLocaleLowerCase("en-US");
  const relative = path.win32.relative(normalizedRoot, normalizedCandidate);
  return relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.win32.sep}`) &&
    !path.win32.isAbsolute(relative)
  );
}

export function isNativePathInside(root: string, candidate: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalizedCandidate = path.resolve(candidate);
  const relative = path.relative(normalizedRoot, normalizedCandidate);
  const lexicalInside = relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
  if (!lexicalInside) return false;
  if (process.platform !== "win32") return true;
  return isWindowsPathInside(normalizedRoot, normalizedCandidate);
}

async function nearestExistingPath(candidate: string): Promise<{ existing: string; suffix: string[] }> {
  const suffix: string[] = [];
  let cursor = path.resolve(candidate);
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) throw new Error(`No existing parent for path: ${candidate}`);
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  return { existing: cursor, suffix };
}

export async function canonicalizePath(candidate: string): Promise<string> {
  const { existing, suffix } = await nearestExistingPath(candidate);
  return path.join(await realpath(existing), ...suffix);
}

export async function resolvePathWithin(
  reference: string,
  scopePath: string,
  workingCopyRoot: string,
): Promise<string> {
  if (!reference || hasAmbiguousTargetFileCharacters(reference)) {
    throw new Error("Path is empty or contains unsupported control characters.");
  }
  const candidate = path.isAbsolute(reference)
    ? path.resolve(reference)
    : path.resolve(scopePath, reference.replaceAll("/", path.sep));
  if (!isNativePathInside(scopePath, candidate) || !isNativePathInside(workingCopyRoot, candidate)) {
    throw new Error(`Path is outside the active working-copy scope: ${reference}`);
  }

  const [canonicalCandidate, canonicalScope, canonicalRoot] = await Promise.all([
    canonicalizePath(candidate),
    canonicalizePath(scopePath),
    canonicalizePath(workingCopyRoot),
  ]);
  if (
    !isNativePathInside(canonicalScope, canonicalCandidate) ||
    !isNativePathInside(canonicalRoot, canonicalCandidate)
  ) {
    throw new Error(`Path resolves outside the active working-copy scope: ${reference}`);
  }
  return candidate;
}

export function toSvnPathArgument(value: string): string {
  return value.includes("@") ? `${value}@` : value;
}

export function toRelativeDisplayPath(scopePath: string, absolutePath: string): string {
  const relative = path.relative(scopePath, absolutePath);
  return relative === "" ? "." : relative.split(path.sep).join("/");
}
