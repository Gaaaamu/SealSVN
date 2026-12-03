import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import type { DiscardConfirmationRequest } from "../lib/discard-confirmation";
import { documentTranslator } from "../i18n/index";
import { Button, Icon } from "./primitives";

export function DiscardChangesDialog({
  request,
  onKeepEditing,
  onDiscard,
}: {
  request: DiscardConfirmationRequest;
  onKeepEditing: () => void;
  onDiscard: () => void;
}) {
  const t = documentTranslator();
  const dialogReference = useDialogKeyboard(onKeepEditing);

  return (
    <div
      class="modal-backdrop"
      role="presentation"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <section
        ref={dialogReference}
        class="modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="discard-changes-title"
        aria-describedby="discard-changes-description"
        tabIndex={-1}
      >
        <header class="modal__header">
          <span class="modal__icon modal__icon--danger">
            <Icon name="warning" />
          </span>
          <div>
            <h2 id="discard-changes-title">{request.title}</h2>
            <p id="discard-changes-description">
              {request.description}
            </p>
          </div>
        </header>
        <footer class="modal__footer">
          <Button type="button" data-dialog-initial-focus onClick={onKeepEditing}>
            {t("common.keepEditing")}
          </Button>
          <Button type="button" tone="danger" icon="discard" onClick={onDiscard}>
            {request.confirmLabel}
          </Button>
        </footer>
      </section>
    </div>
  );
}
