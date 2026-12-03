import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

const stateDirectory = mkdtempSync(
  path.join(os.tmpdir(), `svn-tree-workbench-vitest-${process.pid}-`),
);

process.env.SVN_TREE_WORKBENCH_STATE_DIR = stateDirectory;

afterAll(async () => {
  await rm(stateDirectory, { recursive: true, force: true });
});
