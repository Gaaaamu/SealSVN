import { render } from "preact";
import { useState } from "preact/hooks";
import "@vscode/codicons/dist/codicon.css";
import "../../src/styles.css";
import { OperationFormDialog } from "../../src/components/OperationDialogs";
import { WorkbenchOverlays } from "../../src/components/WorkbenchOverlays";
import { useNoticeCoordinator } from "../../src/hooks/useNoticeCoordinator";
import { documentTranslator, setDocumentLocale } from "../../src/i18n";

setDocumentLocale("zh-CN");
const noop = () => undefined;
function Fixture() {
  const t = documentTranslator();
  const { notice, showNotice, dismissNotice } = useNoticeCoordinator();
  const [dialog, setDialog] = useState(false);
  const [credentials, setCredentials] = useState(false);
  const [failure, setFailure] = useState<{ message: string }>();
  return <>
    <button onClick={() => setDialog(true)}>Open task</button>
    <button onClick={() => setCredentials(true)}>Open credentials</button>
    <button onClick={() => showNotice("无法连接仓库。", "error")}>First error</button>
    <button onClick={() => showNotice("文件被 qa_lock_owner 锁定：Content/" + "LongFolder/".repeat(22) + "asset.uasset", "error")}>Long error</button>
    {dialog ? <OperationFormDialog draft={{ kind: "lock", paths: ["Content/asset.uasset"] }} basePath="C:/fixture" busy={false} failure={failure}
      onCancel={() => setDialog(false)} onReview={() => setFailure({ message: t("errors.http.SVN_LOCK_ALREADY_HELD", { owners: "qa_lock_owner" }) })} /> : null}
    <WorkbenchOverlays credentials={{ open: credentials, onCancel: () => setCredentials(false), onSubmit: async () => undefined }}
      discard={{ request: undefined, onKeepEditing: noop, onDiscard: noop }} notice={notice} onDismissNotice={dismissNotice} />
  </>;
}
render(<Fixture />, document.getElementById("root")!);
