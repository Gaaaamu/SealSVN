import { render } from "preact";
import "@vscode/codicons/dist/codicon.css";
import "../styles.css";
import type { ApiClient } from "../api";
import { IncomingChangesView } from "../components/IncomingChangesView";
import type { RepositoryStatusGroup, RepositoryStatusSnapshot } from "../types";

interface IncomingBenchmarkWindow extends Window {
  __incomingVirtualBenchmark?: { initialInteractiveMs?: number };
}

const benchmarkWindow = window as IncomingBenchmarkWindow;
const startedAt = performance.now();

function createGroup(kind: RepositoryStatusGroup["kind"], start: number, count: number): RepositoryStatusGroup {
  const scopePath = kind === "external" ? "C:\\benchmark\\external" : "C:\\benchmark";
  return {
    kind,
    scopePath,
    path: kind === "external" ? "external" : "",
    target: {
      scopePath,
      workingCopyRoot: scopePath,
      repositoryRoot: "file:///C:/benchmark-repository",
      repositoryUrl: "file:///C:/benchmark-repository/trunk",
      repositoryUuid: kind === "external" ? "benchmark-external" : "benchmark-primary",
      revision: 1,
    },
    againstRevision: 2,
    items: Array.from({ length: count }, (_, offset) => {
      const number = String(start + offset).padStart(5, "0");
      const path = `${kind === "external" ? "external/" : ""}generated-${number}.txt`;
      return {
        path,
        absolutePath: `${scopePath}\\${path.replaceAll("/", "\\")}`,
        name: `generated-${number}.txt`,
        itemStatus: "normal",
        propertyStatus: "none",
        revision: 1,
        isVersioned: true,
        isDirectory: false,
        treeConflicted: false,
        repositoryItemStatus: "modified",
        repositoryPropertyStatus: "none",
        repositoryRevision: 2,
        outOfDate: true,
      };
    }),
  };
}

const snapshot: RepositoryStatusSnapshot = {
  info: {
    scopePath: "C:\\benchmark",
    workingCopyRoot: "C:\\benchmark",
    repositoryRoot: "file:///C:/benchmark-repository",
    repositoryUrl: "file:///C:/benchmark-repository/trunk",
    repositoryUuid: "benchmark-primary",
    revision: 1,
  },
  generatedAt: "2026-07-28T00:00:00.000Z",
  includeExternals: true,
  hasRemoteChanges: true,
  groups: [createGroup("working-copy", 0, 5_000), createGroup("external", 5_000, 5_000)],
};

const api = { fileIcons: async () => ({ icons: {} }) } as unknown as ApiClient;

render(
  <IncomingChangesView
    api={api}
    snapshot={snapshot}
    checking={false}
    readOnly={false}
    includeExternals
    onIncludeExternalsChange={() => undefined}
    onCheck={() => undefined}
    onCancelCheck={() => undefined}
    onUpdate={() => undefined}
  />,
  document.getElementById("root")!,
);

requestAnimationFrame(() => requestAnimationFrame(() => {
  benchmarkWindow.__incomingVirtualBenchmark = { initialInteractiveMs: performance.now() - startedAt };
}));
