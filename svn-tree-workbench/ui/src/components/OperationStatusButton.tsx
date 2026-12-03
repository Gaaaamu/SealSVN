import type { OperationJobSnapshot } from "../types";
import { operationJobStatusPresentation } from "../lib/operation-feedback";
import { documentTranslator } from "../i18n";
import { Icon } from "./primitives";

export function OperationStatusButton({
  job,
  onOpen,
}: {
  job: OperationJobSnapshot;
  onOpen: () => void;
}) {
  const t = documentTranslator();
  const presentation = operationJobStatusPresentation(job.kind, job.state);
  const status = t("job.status", { operation: t(presentation.operationKey), state: t(presentation.stateKey) });
  const label = t("job.openProgress", { status });
  return (
    <button
      class={`app-toolbar__operation-status app-toolbar__operation-status--${presentation.tone}`}
      type="button"
      aria-label={label}
      title={label}
      onClick={onOpen}
    >
      <Icon name={presentation.tone === "failed" ? "warning" : presentation.icon} />
    </button>
  );
}
