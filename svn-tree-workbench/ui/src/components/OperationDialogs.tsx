import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ConflictResolutionChoice, IgnoreMode, OperationKind, OperationPreview, OperationRequest, WorkingCopyInfo } from "../types";
import type { ApiClient } from "../api";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { renameNameSelection, renameSuggestion } from "../lib/rename-suggestion";
import { localizeOperationPreviewForDocument, visibleOperationWarnings, visibleOperationDetails, resolutionActionLabel, operationFollowUp } from "../i18n/operation-presentation";
import { documentTranslator } from "../i18n/index";
import type { MessageKey } from "../i18n/types";
import { LocalPathPicker } from "./LocalPathPicker";
import { Button, Icon } from "./primitives";

export interface OperationDraft {
  kind: OperationKind;
  paths?: string[];
  repositoryUrl?: string;
  accept?: ConflictResolutionChoice;
  /**
   * Opened by a recovery shortcut that previews the form defaults at once: the
   * form stays hidden while that preview is pending and appears, with the same
   * defaults, only when there is a failure to show.
   */
  reviewDirectly?: boolean;
}

// Revert is deliberately absent: gives it a task-specific dialog
// (RevertDialog) instead of this generic form, so the draft kind this module
// presents is narrowed and a revert draft cannot fall back into the form.
type FormOperationKind = Exclude<OperationKind, "revert">;

/** A draft this generic form can present; revert has its own dialog. */
export type OperationFormDraft = OperationDraft & { kind: FormOperationKind };

const META: Record<FormOperationKind, { title: MessageKey; icon: string }> = {
  checkout: { title: "operationForm.meta.checkout.title", icon: "checkout" },
  update: { title: "operationForm.meta.update.title", icon: "cloud-download" },
  lock: { title: "operationForm.meta.lock.title", icon: "lock" },
  unlock: { title: "operationForm.meta.unlock.title", icon: "unlock" },
  cleanup: { title: "operationForm.meta.cleanup.title", icon: "cleanup" },
  resolve: { title: "operationForm.meta.resolve.title", icon: "pass-filled" },
  ignore: { title: "operationForm.meta.ignore.title", icon: "exclude" },
  delete: { title: "operationForm.meta.delete.title", icon: "trash" },
  move: { title: "operationForm.meta.move.title", icon: "move" },
  rename: { title: "operationForm.meta.rename.title", icon: "edit" },
  switch: { title: "operationForm.meta.switch.title", icon: "arrow-swap" },
  relocate: { title: "operationForm.meta.relocate.title", icon: "link-external" },
  branch: { title: "operationForm.meta.branch.title", icon: "branch-tag" },
  tag: { title: "operationForm.meta.tag.title", icon: "tag" },
  merge: { title: "operationForm.meta.merge.title", icon: "merge-revisions" },
  "property-set": { title: "operationForm.meta.propertySet.title", icon: "properties" },
  "property-delete": { title: "operationForm.meta.propertyDelete.title", icon: "trash" },
  "patch-apply": { title: "operationForm.meta.patchApply.title", icon: "diff" },
};

function splitPaths(value: string): string[] {
  return value.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
}

export function OperationFormDialog({
  draft,
  basePath,
  workingCopyInfo,
  busy,
  active = true,
  failure,
  api,
  onCancel,
  onReview,
}: {
  draft: OperationFormDraft;
  basePath: string;
  workingCopyInfo?: WorkingCopyInfo;
  busy: boolean;
  active?: boolean;
  failure?: { message: string; detail?: string };
  /** the scope-bounded picker that finds clean versioned files. */
  api?: ApiClient;
  onCancel: () => void;
  onReview: (request: OperationRequest) => void;
}) {
  const t = documentTranslator();
  const [paths, setPaths] = useState((draft.paths ?? []).join("\n"));
  const [repositoryUrl, setRepositoryUrl] = useState(draft.kind === "switch" ? (workingCopyInfo?.repositoryUrl ?? "") : (draft.repositoryUrl ?? ""));
  const [destination, setDestination] = useState("");
  const [revision, setRevision] = useState("HEAD");
  const [depth, setDepth] = useState(draft.kind === "checkout" ? "infinity" : "working");
  const [message, setMessage] = useState("");
  const [accept, setAccept] = useState<ConflictResolutionChoice>(draft.accept ?? "working");
  const [ignoreMode, setIgnoreMode] = useState<IgnoreMode>("exact");
  const [includeExternals, setIncludeExternals] = useState(true);
  const [source, setSource] = useState(draft.paths?.[0] ?? "");
  const [newName, setNewName] = useState(() => renameSuggestion(draft.paths?.[0] ?? ""));
  const [switchPath, setSwitchPath] = useState(draft.paths?.[0] ?? "");
  const [fromRepositoryRoot, setFromRepositoryRoot] = useState(workingCopyInfo?.repositoryRoot ?? "");
  const [toRepositoryRoot, setToRepositoryRoot] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  /**
   * The pre-filled name is offered selected once per presented draft: the first
   * focus replaces the stem while leaving the extension visible, and later
   * focus returns to normal caret placement.
   */
  const selectNewNameStem = useRef(true);
  /**
   * which field the path picker is filling. The change list can only
   * offer what `svn status` reports, so a clean versioned file has to be found
   * another way; Move, Rename, Lock, and Unlock are the operations that can
   * legitimately target one.
   */
  const pickerPurpose = draft.kind === "move" || draft.kind === "rename"
    ? "source" as const
    : draft.kind === "lock" || draft.kind === "unlock"
      ? draft.kind
      : undefined;
  const dialogReference = useDialogKeyboard(() => {
    if (!busy) onCancel();
  }, active);
  // The initial state above already matches the draft; resetting again after
  // mount would wipe anything typed before the effect ran. Reset only when the
  // dialog is reused for a different operation.
  const formKind = useRef(draft.kind);
  useEffect(() => {
    if (formKind.current === draft.kind) return;
    formKind.current = draft.kind;
    setPaths((draft.paths ?? []).join("\n"));
    setRepositoryUrl(draft.kind === "switch" ? (workingCopyInfo?.repositoryUrl ?? "") : (draft.repositoryUrl ?? ""));
    setDestination("");
    setRevision("HEAD");
    setDepth(draft.kind === "checkout" ? "infinity" : "working");
    setMessage("");
    setAccept(draft.accept ?? "working");
    setIgnoreMode("exact");
    setIncludeExternals(true);
    setSource(draft.paths?.[0] ?? "");
    setNewName(renameSuggestion(draft.paths?.[0] ?? ""));
    selectNewNameStem.current = true;
    setSwitchPath(draft.paths?.[0] ?? "");
    setFromRepositoryRoot(workingCopyInfo?.repositoryRoot ?? "");
    setToRepositoryRoot("");
  }, [draft.kind]);
  const pathList = useMemo(() => splitPaths(paths), [paths]);
  const meta = META[draft.kind];
  const canReview = draft.kind === "checkout"
    ? Boolean(repositoryUrl.trim() && destination.trim())
    : draft.kind === "move"
      ? Boolean(source.trim() && destination.trim())
      : draft.kind === "rename"
        ? Boolean(source.trim() && newName.trim())
        : draft.kind === "switch"
          ? Boolean(repositoryUrl.trim())
          : draft.kind === "relocate"
            ? Boolean(fromRepositoryRoot.trim() && toRepositoryRoot.trim())
            : draft.kind === "cleanup" || draft.kind === "update" || pathList.length > 0;

  const review = () => {
    if (draft.kind === "checkout") {
      onReview({ kind: "checkout", repositoryUrl, destination, revision, depth, includeExternals });
    } else if (draft.kind === "update") {
      onReview({ kind: "update", paths: pathList, revision, depth, includeExternals });
    } else if (draft.kind === "cleanup") {
      onReview({ kind: "cleanup" });
    } else if (draft.kind === "delete") {
      onReview({ kind: "delete", paths: pathList });
    } else if (draft.kind === "move") {
      onReview({ kind: "move", source: source.trim(), destination: destination.trim() });
    } else if (draft.kind === "rename") {
      onReview({ kind: "rename", source: source.trim(), name: newName.trim() });
    } else if (draft.kind === "switch") {
      onReview({ kind: "switch", ...(switchPath.trim() ? { path: switchPath.trim() } : {}), repositoryUrl: repositoryUrl.trim(), revision, depth, includeExternals });
    } else if (draft.kind === "relocate") {
      onReview({ kind: "relocate", fromRepositoryRoot: fromRepositoryRoot.trim(), toRepositoryRoot: toRepositoryRoot.trim() });
    } else if (draft.kind === "lock") {
      onReview({ kind: "lock", paths: pathList, message });
    } else if (draft.kind === "unlock") {
      onReview({ kind: draft.kind, paths: pathList });
    } else if (draft.kind === "resolve") {
      onReview({ kind: "resolve", paths: pathList, accept });
    } else {
      onReview({ kind: "ignore", paths: pathList, mode: ignoreMode });
    }
  };

  return (
    <div class="modal-backdrop" role="presentation" style={active ? undefined : { display: "none" }}>
      <section ref={dialogReference} class="modal operation-form" role="dialog" aria-modal="true" aria-labelledby="operation-form-title" tabIndex={-1}>
        <header class="modal__header">
          <span class={`modal__icon operation-tone--${draft.kind}`}><Icon name={meta.icon} /></span>
          <div>
            <h2 id="operation-form-title">{t(meta.title)}</h2>
          </div>
        </header>
        <div class="operation-form__body">
          {failure ? (
            <div class="operation-form__failure form-field--wide" role="alert">
              <p><Icon name="warning" />{failure.message}</p>
              {failure.detail ? <details><summary>{t("feedback.errorDetails")}</summary><p>{failure.detail}</p></details> : null}
            </div>
          ) : null}
          {draft.kind === "checkout" ? (
            <>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.repositoryUrl")}</span>
                <input value={repositoryUrl} onInput={(event) => setRepositoryUrl(event.currentTarget.value)} placeholder="https://server/svn/project/trunk" />
              </label>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.absoluteDestinationPath")}</span>
                <input value={destination} onInput={(event) => setDestination(event.currentTarget.value)} placeholder={t("operationForm.checkoutPathPlaceholder")} />
                <small>{t("operationForm.checkoutBase", { basePath })}</small>
              </label>
              <label class="form-field">
                <span>{t("operationForm.revision")}</span>
                <input value={revision} onInput={(event) => setRevision(event.currentTarget.value)} placeholder="HEAD" />
              </label>
              <label class="form-field">
                <span>{t("operationForm.depth")}</span>
                <select value={depth} onChange={(event) => setDepth(event.currentTarget.value)}>
                  <option value="infinity">{t("operationForm.depthInfinity")}</option>
                  <option value="immediates">{t("operationForm.depthImmediates")}</option>
                  <option value="files">{t("operationForm.depthFiles")}</option>
                  <option value="empty">{t("operationForm.depthEmpty")}</option>
                </select>
              </label>
              <label class="form-field form-field--wide form-field--checkbox">
                <input type="checkbox" checked={includeExternals} onChange={(event) => setIncludeExternals(event.currentTarget.checked)} />
                <span>{t("operationForm.checkoutConfiguredExternals")}</span>
              </label>
            </>
          ) : draft.kind === "update" ? (
            <>
              <div class="operation-callout form-field--wide">
                <Icon name="cloud-download" />
                <span>{pathList.length ? t("operationForm.updateSelectedPaths", { count: pathList.length }) : t("operationForm.updateActiveScope")}</span>
              </div>
              {pathList.length ? (
                <label class="form-field form-field--wide">
                  <span>{t("operationForm.exactSelectedPaths")}</span>
                  <textarea value={paths} readOnly rows={Math.min(Math.max(pathList.length, 3), 8)} />
                </label>
              ) : null}
              <label class="form-field">
                <span>{t("operationForm.revision")}</span>
                <input value={revision} onInput={(event) => setRevision(event.currentTarget.value)} placeholder="HEAD" />
              </label>
              <label class="form-field">
                <span>{t("operationForm.depth")}</span>
                <select value={depth} onChange={(event) => setDepth(event.currentTarget.value)}>
                  <option value="working">{t("operationForm.depthWorking")}</option>
                  <option value="infinity">{t("operationForm.depthInfinity")}</option>
                  <option value="immediates">{t("operationForm.depthImmediates")}</option>
                  <option value="files">{t("operationForm.depthFiles")}</option>
                  <option value="empty">{t("operationForm.depthEmpty")}</option>
                </select>
              </label>
              <label class="form-field form-field--wide form-field--checkbox">
                <input type="checkbox" checked={includeExternals} onChange={(event) => setIncludeExternals(event.currentTarget.checked)} />
                <span>{t("operationForm.updateConfiguredExternals")}</span>
              </label>
            </>
          ) : draft.kind === "delete" ? (
            <>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.versionedPathsToDelete")}</span>
                <textarea value={paths} onInput={(event) => setPaths(event.currentTarget.value)} rows={Math.min(Math.max(pathList.length + 1, 4), 10)} placeholder={t("operationForm.relativePathPlaceholder")} />
              </label>
            </>
          ) : draft.kind === "move" ? (
            <>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.sourcePath")}</span>
                <input value={source} onInput={(event) => setSource(event.currentTarget.value)} placeholder={t("operationForm.relativePathPlaceholder")} />
                <Button compact icon="files" data-testid="operation-form-browse-source" onClick={() => setPickerOpen(true)}>
                  {t("operation.localPathPicker.browse")}
                </Button>
              </label>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.destinationPath")}</span>
                <input value={destination} onInput={(event) => setDestination(event.currentTarget.value)} placeholder={t("operationForm.relativePathPlaceholder")} />
              </label>
            </>
          ) : draft.kind === "rename" ? (
            <>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.sourcePath")}</span>
                <input value={source} onInput={(event) => setSource(event.currentTarget.value)} placeholder={t("operationForm.relativePathPlaceholder")} />
                <Button compact icon="files" data-testid="operation-form-browse-source" onClick={() => setPickerOpen(true)}>
                  {t("operation.localPathPicker.browse")}
                </Button>
              </label>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.newName")}</span>
                <input
                  value={newName}
                  data-dialog-initial-focus={source.trim() ? true : undefined}
                  onFocus={(event) => {
                    if (!selectNewNameStem.current) return;
                    selectNewNameStem.current = false;
                    const { start, end } = renameNameSelection(event.currentTarget.value);
                    event.currentTarget.setSelectionRange(start, end);
                  }}
                  onInput={(event) => setNewName(event.currentTarget.value)}
                  placeholder={t("operationForm.newNamePlaceholder")}
                />
              </label>
            </>
          ) : draft.kind === "switch" ? (
            <>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.currentRepositoryUrl")}</span>
                <input value={workingCopyInfo?.repositoryUrl ?? t("operationForm.unavailable")} readOnly />
              </label>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.workingCopyPathOptional")}</span>
                <input value={switchPath} onInput={(event) => setSwitchPath(event.currentTarget.value)} placeholder={t("operationForm.switchPathPlaceholder")} />
              </label>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.targetRepositoryUrl")}</span>
                <input value={repositoryUrl} onInput={(event) => setRepositoryUrl(event.currentTarget.value)} placeholder="https://server/svn/project/branches/feature" />
              </label>
              <label class="form-field">
                <span>{t("operationForm.revision")}</span>
                <input value={revision} onInput={(event) => setRevision(event.currentTarget.value)} placeholder="HEAD" />
              </label>
              <label class="form-field">
                <span>{t("operationForm.depth")}</span>
                <select value={depth} onChange={(event) => setDepth(event.currentTarget.value)}>
                  <option value="working">{t("operationForm.depthWorking")}</option>
                  <option value="infinity">{t("operationForm.depthInfinity")}</option>
                  <option value="immediates">{t("operationForm.depthImmediates")}</option>
                  <option value="files">{t("operationForm.depthFiles")}</option>
                  <option value="empty">{t("operationForm.depthEmpty")}</option>
                </select>
              </label>
              <label class="form-field form-field--wide form-field--checkbox">
                <input type="checkbox" checked={includeExternals} onChange={(event) => setIncludeExternals(event.currentTarget.checked)} />
                <span>{t("operationForm.switchConfiguredExternals")}</span>
              </label>
            </>
          ) : draft.kind === "relocate" ? (
            <>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.currentRepositoryRoot")}</span>
                <input value={fromRepositoryRoot} readOnly />
              </label>
              <label class="form-field form-field--wide">
                <span>{t("operationForm.newRepositoryRoot")}</span>
                <input value={toRepositoryRoot} onInput={(event) => setToRepositoryRoot(event.currentTarget.value)} placeholder="https://new-server/svn/project" />
              </label>
            </>
          ) : draft.kind === "cleanup" ? (
            <dl class="operation-details form-field--wide"><div class="operation-details__row"><dt>{t("operation.detail.working-copy-root")}</dt><dd>{workingCopyInfo?.workingCopyRoot ?? basePath}</dd></div></dl>
          ) : (
            <label class="form-field form-field--wide">
              <span>{t("operationForm.pathsRelativeToScope")}</span>
              <textarea value={paths} onInput={(event) => setPaths(event.currentTarget.value)} rows={Math.min(Math.max(pathList.length + 1, 4), 10)} placeholder={t("operationForm.relativePathPlaceholder")} />
              {pickerPurpose === "lock" || pickerPurpose === "unlock" ? (
                <Button compact icon="files" data-testid="operation-form-browse-paths" onClick={() => setPickerOpen(true)}>
                  {t("operation.localPathPicker.browse")}
                </Button>
              ) : null}
            </label>
          )}
          {draft.kind === "lock" ? (
            <label class="form-field form-field--wide">
              <span>{t("operationForm.lockMessageOptional")}</span>
              <textarea value={message} onInput={(event) => setMessage(event.currentTarget.value)} rows={3} placeholder={t("operationForm.lockMessagePlaceholder")} />
            </label>
          ) : null}
          {draft.kind === "resolve" ? (
            <label class="form-field form-field--wide">
              <span>{t("operationForm.resolutionSource")}</span>
              <select value={accept} onChange={(event) => setAccept(event.currentTarget.value as ConflictResolutionChoice)}>
                <option value="working">{t("operationForm.resolutionWorking")}</option>
                <option value="merge-directories">{t("operationForm.resolutionMergeDirectories")}</option>
                <option value="mine-full">{t("operationForm.resolutionMineFull")}</option>
                <option value="theirs-full">{t("operationForm.resolutionTheirsFull")}</option>
              </select>
            </label>
          ) : null}
          {draft.kind === "ignore" ? (
            <label class="form-field form-field--wide">
              <span>{t("operationForm.ignoreRule")}</span>
              <select value={ignoreMode} onChange={(event) => setIgnoreMode(event.currentTarget.value as IgnoreMode)}>
                <option value="exact">{t("operationForm.ignoreExact")}</option>
                <option value="extension">{t("operationForm.ignoreExtension")}</option>
              </select>
              {ignoreMode === "extension" ? <small class="form-field__warning">{t("operationForm.ignoreExtensionWarning")}</small> : null}
            </label>
          ) : null}
        </div>
        <footer class="modal__footer">
          <Button disabled={busy} onClick={onCancel}>{t("common.cancel")}</Button>
          <Button tone={draft.kind === "delete" || (draft.kind === "resolve" && accept !== "working" && accept !== "merge-directories") ? "danger" : "primary"} disabled={busy || !canReview} onClick={review} icon="eye" loading={busy}>
            {busy ? t("operationForm.checking") : t("operationForm.reviewExactOperation")}
          </Button>
        </footer>
      </section>
      {pickerOpen && pickerPurpose && api ? (
        <LocalPathPicker
          api={api}
          purpose={pickerPurpose}
          onCancel={() => setPickerOpen(false)}
          onSelect={(relativePath) => {
            // Lock and Unlock take a list; Move and Rename take one exact path.
            if (pickerPurpose === "source") {
              setSource(relativePath);
            } else {
              setPaths((current) => (splitPaths(current).includes(relativePath)
                ? current
                : [...splitPaths(current), relativePath].join("\n")));
            }
            setPickerOpen(false);
          }}
        />
      ) : null}
    </div>
  );
}

/** A preview this modal can confirm; revert confirms in RevertDialog. */
export type FormOperationPreview = Omit<OperationPreview, "kind"> & { kind: FormOperationKind };

/**
 * Narrows a preview to the kinds this generic modal still confirms. Written as
 * an explicit guard because `OperationPreview` is one interface rather than a
 * discriminated union, so a plain `kind` comparison does not narrow the object.
 */
export function isFormOperationPreview(preview: OperationPreview | undefined): preview is FormOperationPreview {
  return preview !== undefined && preview.kind !== "revert";
}

export function OperationConfirmDialog({
  preview,
  scopeLabel,
  busy,
  onCancel,
  onConfirm,
}: {
  preview: FormOperationPreview;
  /** How the session scope "." reads in the path list. */
  scopeLabel?: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = documentTranslator();
  const resolutionChoice = preview.kind === "resolve"
    ? preview.details.find((detail) => detail.id === "accept")?.value.trim().toLocaleLowerCase()
    : undefined;
  // Transitional fallback: previews without a server-compiled plan keep the
  // kind-based destructive judgement. removes the fallback once every
  // operation preview carries a plan; the server-derived tier is authoritative.
  const destructive = preview.plan
    ? preview.plan.confirmationTier === "consequence"
    : preview.kind === "delete" || (preview.kind === "resolve" && resolutionChoice !== "working" && resolutionChoice !== "merge-directories");
  const displayPreview = localizeOperationPreviewForDocument(preview);
  const resolutionAction = resolutionActionLabel(resolutionChoice, t);
  const action = resolutionAction ?? t(META[preview.kind].title);
  const mainDetails = visibleOperationDetails(displayPreview).filter((detail) => !resolutionAction || detail.id !== "accept");
  const followUp = operationFollowUp(displayPreview);
  const risks = visibleOperationWarnings(displayPreview).filter((warning) => warning !== followUp);
  const dialogReference = useDialogKeyboard(() => {
    if (!busy) onCancel();
  });
  return (
    <div class="modal-backdrop" role="presentation">
      <section ref={dialogReference} class={`modal operation-confirm operation-confirm--${destructive ? "danger" : "default"}`} role="dialog" aria-modal="true" aria-labelledby="operation-confirm-title" tabIndex={-1}>
        <header class="modal__header">
          <span class={`modal__icon operation-tone--${preview.kind}`}><Icon name={META[preview.kind].icon} /></span>
          <div>
            <h2 id="operation-confirm-title">{action}</h2>
          </div>
        </header>
        {mainDetails.length ? <dl class="operation-details">{mainDetails.map((detail) => <div key={`${detail.label}:${detail.value}`} class={`operation-details__row operation-details__row--${detail.tone ?? "default"}`}><dt>{detail.label}</dt><dd>{detail.value}</dd></div>)}</dl> : null}
        {risks.length ? <div class="operation-warnings"><p><Icon name="warning" />{risks[0]}</p>{risks.length > 1 ? <details class="task-details"><summary>{t("feedback.detailsCount", { count: risks.length - 1 })}</summary><ul>{risks.slice(1).map((risk) => <li key={risk}>{risk}</li>)}</ul></details> : null}</div> : null}
        {preview.paths.length > 1 ? <div class="modal__list-header"><span>{t("confirmation.exactPaths")}</span><span>{preview.paths.length}</span></div> : null}
        <ul class="modal__path-list">{preview.paths.map((itemPath) => <li key={itemPath}>{itemPath === "." ? scopeLabel ?? t("confirmation.workingCopyRoot") : itemPath}</li>)}</ul>
        {followUp ? <p class="operation-confirm__note">{followUp}</p> : null}
        <footer class="modal__footer">
          <Button disabled={busy} onClick={onCancel} data-dialog-initial-focus>{t("common.cancel")}</Button>
          <Button tone={destructive ? "danger" : "primary"} disabled={busy} onClick={onConfirm} icon="check" loading={busy}>
            {busy ? t("confirmation.running") : action}
          </Button>
        </footer>
      </section>
    </div>
  );
}

/**
 * Shown while a recovery shortcut fetches its one-time preview, in the same
 * shell the confirmation will use. Cancel stays available: the caller
 * releases the write intent and discards a preview that arrives later.
 */
export function OperationPreviewPendingDialog({ kind, onCancel }: { kind: FormOperationKind; onCancel: () => void }) {
  const t = documentTranslator();
  const dialogReference = useDialogKeyboard(onCancel);
  return (
    <div class="modal-backdrop" role="presentation">
      <section ref={dialogReference} class="modal operation-confirm operation-confirm--default" role="dialog" aria-modal="true" aria-labelledby="operation-pending-title" aria-busy="true" tabIndex={-1} data-testid="operation-preview-pending">
        <header class="modal__header">
          <span class={`modal__icon operation-tone--${kind}`}><Icon name={META[kind].icon} /></span>
          <div>
            <h2 id="operation-pending-title">{t(META[kind].title)}</h2>
          </div>
        </header>
        <footer class="modal__footer">
          <Button data-dialog-initial-focus onClick={onCancel}>{t("common.cancel")}</Button>
          {/* The pending action itself carries the replacing loading icon. */}
          <Button tone="primary" icon="check" loading disabled>{t("operationForm.preparingPreview")}</Button>
        </footer>
      </section>
    </div>
  );
}
