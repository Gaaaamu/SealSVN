import { render } from "preact";
import { useState } from "preact/hooks";
import "@vscode/codicons/dist/codicon.css";
import "../../src/styles.css";
import { OperationProgressDialog } from "../../src/components/OperationProgressDialog";
import { parseOperationOutputEvents } from "../../src/lib/operation-output";
import type { OperationJobSnapshot } from "../../src/types";
import { setDocumentLocale } from "../../src/i18n";

const query = new URLSearchParams(location.search);
const mode = query.get("mode") ?? "commit";
setDocumentLocale(query.get("locale") === "en-US" ? "en-US" : "zh-CN");
const prefix = "Content/Blueprints/Weapons/GreatSword/Animations/Attack/";
const ordinary = (index: number) => `${mode === "update" ? "U    " : "Sending        "}${prefix}AM_GreatSword_Attack_${index}.uasset`;
const lines = mode === "large" ? Array.from({ length: 10_000 }, (_, index) => ordinary(index))
  : Array.from({ length: 16 }, (_, index) => ordinary(index + 1));
if (mode !== "success") {
  lines.splice(3, 0,
    "svn: E195022: Commit failed (details follow):",
    `svn: E155011: File 'C:/fixture/${prefix}AM_GreatSword_Attack_4.uasset' is out of date`,
  );
  lines.splice(mode === "large" ? 9_999 : 9, 0,
    `svn: E000013: Can't open 'C:/fixture/${prefix}AM_GreatSword_Attack_9.uasset': ${mode === "long" || mode === "large" ? "The server could not complete this request. ".repeat(12) + "Review the affected file before trying again." : "Permission denied"}`,
  );
}
const rows = parseOperationOutputEvents(lines.map((text, index) => ({ sequence: index + 1, at: "", kind: text.startsWith("svn:") ? "stderr" as const : "stdout" as const, text })));
const job: OperationJobSnapshot = {
  id: `result-smoke-${mode}`, kind: mode === "update" ? "update" : "commit",
  state: mode === "success" ? "succeeded" : "failed", resourceKey: "C:/fixture",
  createdAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z", cancellable: false,
  progress: { phase: "complete", message: "", processedItems: rows.length }, recentEvents: [],
  resultMayBePartial: mode === "update", remoteOutcomeNeedsVerification: mode === "unknown",
};
const noop = () => undefined;
function Fixture() {
  const [visible, setVisible] = useState(true);
  return visible ? <OperationProgressDialog job={job} rows={rows} conflicts={[]} inlinePostflightPending={false} resultState="complete" readOnly
    onUpdate={noop} onHide={() => setVisible(false)} onCancel={async () => job} onFocusConflictPath={noop}
    onRevealPath={(path) => { document.documentElement.dataset.revealedPath = path; }}
    onLoadConflict={async () => { throw new Error("Fixture has no conflicts"); }}
    onPreviewResolve={async () => { throw new Error("Fixture is read-only"); }}
    onExecuteResolve={async () => job} onReleaseResolvePreview={noop} onOpenConflictEditor={noop} onInspectResult={noop}
  /> : null;
}
render(<Fixture />, document.getElementById("root")!);
