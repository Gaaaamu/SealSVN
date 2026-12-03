import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runBenchmarkCli, summarizeSamples } from "./benchmark-utils.mjs";
import { launchElectronPageHost } from "./electron-page-host.mjs";

const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), "..");
const uiRoot = path.join(root, "ui");
const fixtureRowCount = 10_000;
const maxMountedRows = 300;
const contracts = Object.freeze({
  initialInteractiveP95Ms: 250,
  operationP95Ms: 50,
});

async function runBenchmarkActions(page) {
  return page.evaluate(async () => {
    const nextFrames = async (count = 2) => {
      for (let index = 0; index < count; index += 1) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    };
    const measure = async (action) => {
      const startedAt = performance.now();
      action();
      await nextFrames();
      return performance.now() - startedAt;
    };
    const grid = document.querySelector('[data-testid="incoming-changes-grid"]');
    const selectAll = document.querySelector('[data-testid="incoming-working-copy-select"]');
    const collapse = document.querySelector('[data-testid="incoming-working-copy-toggle"]');
    const filter = document.querySelector('[data-testid="incoming-filter"]');
    if (!(grid instanceof HTMLElement) || !(selectAll instanceof HTMLInputElement) || !(collapse instanceof HTMLButtonElement) || !(filter instanceof HTMLInputElement)) {
      throw new Error("Incoming virtual benchmark controls are missing.");
    }
    const initialMountedRows = grid.querySelectorAll('[role=row]').length;
    const initialLogicalRows = Number(grid.getAttribute("aria-rowcount"));
    const selectGroupMs = await measure(() => selectAll.click());
    const collapseGroupMs = await measure(() => collapse.click());
    const scrollToEndMs = await measure(() => {
      grid.scrollTop = grid.scrollHeight;
      grid.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const filterMs = await measure(() => {
      filter.value = "generated-09999";
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const mountedRowCount = grid.querySelectorAll('[role=row]').length;
    return {
      selectGroupMs,
      collapseGroupMs,
      filterMs,
      scrollToEndMs,
      initialMountedRows,
      initialLogicalRows,
      mountedRowCount,
    };
  });
}

async function measureSyntheticLegacyFullDom(page) {
  return page.evaluate(async (rowCount) => {
    const container = document.createElement("div");
    container.setAttribute("data-benchmark", "synthetic-legacy-full-dom");
    const startedAt = performance.now();
    for (let index = 0; index < rowCount; index += 1) {
      const row = document.createElement("div");
      row.className = "incoming-row";
      row.textContent = `legacy-${index}`;
      container.append(row);
    }
    document.body.append(container);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const durationMs = performance.now() - startedAt;
    const domRows = container.childElementCount;
    container.remove();
    return { durationMs, domRows };
  }, fixtureRowCount);
}

function assertContracts(result) {
  if (result.virtualDom.initialMountedRows.p95Ms > maxMountedRows || result.virtualDom.mountedRows.p95Ms > maxMountedRows) {
    throw new Error(`Incoming virtual benchmark mounted more than ${maxMountedRows} rows.`);
  }
  if (result.virtualDom.logicalRows.p95Ms !== fixtureRowCount + 2) {
    throw new Error(`Incoming virtual benchmark expected ${fixtureRowCount + 2} logical rows before filtering, received ${result.virtualDom.logicalRows.p95Ms}.`);
  }
  if (result.initialInteractive.p95Ms > contracts.initialInteractiveP95Ms) {
    throw new Error(`Incoming virtual initial interactive p95 ${result.initialInteractive.p95Ms} ms exceeds ${contracts.initialInteractiveP95Ms} ms.`);
  }
  for (const [name, summary] of Object.entries(result.operations)) {
    if (summary.p95Ms > contracts.operationP95Ms) {
      throw new Error(`Incoming virtual ${name} p95 ${summary.p95Ms} ms exceeds ${contracts.operationP95Ms} ms.`);
    }
  }
}

export async function runIncomingVirtualBenchmark({ runs = 3, enforceContracts = false } = {}) {
  const { createServer } = await import(pathToFileURL(path.join(uiRoot, "node_modules", "vite", "dist", "node", "index.js")).href);
  const server = await createServer({
    root: uiRoot,
    clearScreen: false,
    // No file watching: the benchmark never edits sources, and a watcher that
    // is still starting when an early failure closes the server leaks
    // hundreds of handles that keep the process alive.
    server: { host: "127.0.0.1", port: 0, watch: null },
  });
  let host;
  const hostDirectory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-incoming-benchmark-"));
  try {
    await server.listen();
    const baseUrl = server.resolvedUrls?.local[0];
    if (!baseUrl) throw new Error("Incoming virtual benchmark Vite server did not publish a local URL.");
    host = await launchElectronPageHost(hostDirectory);
    const initialInteractive = [];
    const selectGroup = [];
    const collapseGroup = [];
    const filter = [];
    const scrollToEnd = [];
    const initialMountedRows = [];
    const mountedRows = [];
    const logicalRows = [];
    const syntheticLegacyFullDom = [];
    for (let index = 0; index < runs; index += 1) {
      const page = await host.newPage();
      await page.goto(`${baseUrl}incoming-virtual-benchmark.html`, { waitUntil: "domcontentloaded", timeout: 15_000 });
      await page.waitForFunction(() => Number.isFinite(window.__incomingVirtualBenchmark?.initialInteractiveMs), undefined, { timeout: 15_000 });
      initialInteractive.push(await page.evaluate(() => window.__incomingVirtualBenchmark.initialInteractiveMs));
      const legacy = await measureSyntheticLegacyFullDom(page);
      syntheticLegacyFullDom.push(legacy.durationMs);
      const actions = await runBenchmarkActions(page);
      selectGroup.push(actions.selectGroupMs);
      collapseGroup.push(actions.collapseGroupMs);
      filter.push(actions.filterMs);
      scrollToEnd.push(actions.scrollToEndMs);
      initialMountedRows.push(actions.initialMountedRows);
      mountedRows.push(actions.mountedRowCount);
      logicalRows.push(actions.initialLogicalRows);
      await page.close();
    }
    const result = {
      schemaVersion: 1,
      fixture: { incomingRecordCount: fixtureRowCount, ownerGroupCount: 2 },
      contracts: { maxMountedRows, ...contracts },
      initialInteractive: summarizeSamples(initialInteractive),
      operations: {
        selectGroup: summarizeSamples(selectGroup),
        collapseGroup: summarizeSamples(collapseGroup),
        filter: summarizeSamples(filter),
        scrollToEnd: summarizeSamples(scrollToEnd),
      },
      virtualDom: {
        initialMountedRows: summarizeSamples(initialMountedRows),
        mountedRows: summarizeSamples(mountedRows),
        logicalRows: summarizeSamples(logicalRows),
      },
      syntheticLegacyFullDom: summarizeSamples(syntheticLegacyFullDom),
    };
    if (enforceContracts) assertContracts(result);
    return result;
  } finally {
    // Each step runs even if an earlier one fails, so a failed launch still
    // closes the Vite server and removes the host directory.
    await host?.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await rm(hostDirectory, { recursive: true, force: true });
  }
}

if (path.resolve(process.argv[1] ?? "") === scriptPath) {
  await runBenchmarkCli("Incoming virtual benchmark", async () => {
    const result = await runIncomingVirtualBenchmark({ enforceContracts: process.argv.includes("--enforce") });
    return `${JSON.stringify(result, null, 2)}
`;
  });
}
