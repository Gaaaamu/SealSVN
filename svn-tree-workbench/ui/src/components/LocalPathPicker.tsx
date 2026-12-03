import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { describeApiError, type ApiClient } from "../api";
import type { LocalPathEntry, LocalPathListing } from "../types";
import { documentTranslator } from "../i18n";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { formatByteSize } from "../lib/format-bytes";
import { Button, Icon, IconButton, Spinner } from "./primitives";

export interface LocalPathPickerProps {
  api: ApiClient;
  /** The file name the field is collecting a path for, shown in the heading. */
  purpose: "source" | "lock" | "unlock";
  onSelect: (relativePath: string) => void;
  onCancel: () => void;
}

/**
 * choose a path that the change list cannot show.
 *
 * `svn status` reports only what differs from BASE, so a clean versioned file
 * used to be reachable only by typing its path from memory. This walks the
 * active scope one directory level per request and never runs a whole-disk
 * scan. Selecting here authorizes nothing: the operation that follows still
 * previews and re-validates the exact path server-side.
 */
export function LocalPathPicker({ api, purpose, onSelect, onCancel }: LocalPathPickerProps) {
  const t = documentTranslator();
  const dialogReference = useDialogKeyboard(onCancel);
  const [listing, setListing] = useState<LocalPathListing>();
  const [directory, setDirectory] = useState(".");
  const [selected, setSelected] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [loading, setLoading] = useState(true);
  const abort = useRef<AbortController>();

  const load = useCallback(async (nextDirectory: string) => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    setFailure(undefined);
    try {
      const next = await api.localPaths(nextDirectory, controller.signal);
      if (controller.signal.aborted) return;
      setListing(next);
      setDirectory(next.path);
      setSelected(undefined);
    } catch (error) {
      if (controller.signal.aborted) return;
      setFailure(describeApiError(error, t).message);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [api, t]);

  useEffect(() => {
    void load(".");
    return () => abort.current?.abort();
  }, [load]);

  const parent = directory === "." ? undefined : directory.split("/").slice(0, -1).join("/") || ".";
  const selectable = (entry: LocalPathEntry) => !entry.isDirectory && !entry.isLink;
  const chosen = listing?.entries.find((entry) => entry.path === selected);

  return (
    <div class="modal-backdrop" role="presentation">
      <section
        ref={dialogReference}
        class="modal local-path-picker"
        role="dialog"
        aria-modal="true"
        aria-labelledby="local-path-picker-title"
        data-testid="local-path-picker"
        tabIndex={-1}
      >
        <header class="modal__header">
          <span class="modal__icon operation-tone--lock"><Icon name="files" /></span>
          <div>
            <h2 id="local-path-picker-title">{t(`operation.localPathPicker.title.${purpose}` as "operation.localPathPicker.title.source")}</h2>
          </div>
        </header>

        <div class="local-path-picker__toolbar">
          <Button
            icon="arrow-up"
            disabled={parent === undefined || loading}
            data-testid="local-path-picker-up"
            onClick={() => { if (parent !== undefined) void load(parent); }}
          >
            {t("operation.localPathPicker.up")}
          </Button>
          <code class="local-path-picker__cwd" data-testid="local-path-picker-cwd">{directory}</code>
          <Button icon="refresh" loading={loading} onClick={() => void load(directory)}>{t("operation.localPathPicker.refresh")}</Button>
        </div>

        {failure ? (
          <p class="operation-warnings" role="alert"><Icon name="warning" />{failure}</p>
        ) : null}
        {listing?.incomplete ? (
          <p class="operation-warnings" role="alert">
            <Icon name="warning" />
            {t("operation.localPathPicker.incomplete", {
              names: listing.skipped.filter((entry) => entry.reason === "unreadable").map((entry) => entry.name).join(", "),
            })}
          </p>
        ) : null}

        <div class="local-path-picker__list" role="listbox" aria-label={t("operation.localPathPicker.listAria")}>
          {loading && !listing ? <p class="local-path-picker__loading"><Spinner />{t("operation.localPathPicker.loading")}</p> : null}
          {listing?.entries.length === 0 ? <p class="local-path-picker__empty">{t("operation.localPathPicker.empty")}</p> : null}
          {listing?.entries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              role="option"
              aria-selected={entry.path === selected}
              class={`local-path-picker__row${entry.path === selected ? " local-path-picker__row--selected" : ""}${entry.isLink ? " local-path-picker__row--disabled" : ""}`}
              data-testid={`local-path-picker-row-${entry.path}`}
              disabled={entry.isLink}
              onClick={() => {
                if (entry.isDirectory) void load(entry.path);
                else if (selectable(entry)) setSelected(entry.path);
              }}
            >
              <span class="local-path-picker__icon"><Icon name={entry.isDirectory ? "folder" : entry.isLink ? "link-external" : "file"} /></span>
              <span class="local-path-picker__name">{entry.name}</span>
              <span class="local-path-picker__meta">
                {entry.isLink
                  ? t("operation.localPathPicker.link")
                  : entry.versioned
                    ? t(entry.changed
                      ? "operation.localPathPicker.versionedChanged"
                      : "operation.localPathPicker.versionedClean")
                    : t("operation.localPathPicker.unversioned")}
                {entry.size === undefined ? "" : ` · ${formatByteSize(entry.size)}`}
              </span>
            </button>
          ))}
        </div>

        <footer class="local-path-picker__footer">
          <span class="local-path-picker__choice" data-testid="local-path-picker-choice">
            {chosen ? chosen.path : t("operation.localPathPicker.nothingSelected")}
          </span>
          <Button onClick={onCancel}>{t("operation.localPathPicker.cancel")}</Button>
          <Button
            tone="primary"
            disabled={selected === undefined}
            data-testid="local-path-picker-confirm"
            onClick={() => { if (selected !== undefined) onSelect(selected); }}
          >
            {t("operation.localPathPicker.use")}
          </Button>
        </footer>
      </section>
    </div>
  );
}
