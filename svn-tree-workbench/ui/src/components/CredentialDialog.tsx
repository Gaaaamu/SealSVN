import { createPortal } from "preact/compat";
import { useState } from "preact/hooks";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { documentTranslator } from "../i18n/index";
import { Button, Icon, Spinner } from "./primitives";

export function CredentialDialog({
  initialUsername = "",
  repositoryRoot,
  relocateScope,
  onCancel,
  onSubmit,
}: {
  initialUsername?: string;
  /** The repository this lease will be bound to, from the session identity. */
  repositoryRoot?: string;
  /**
   * set only when a Relocate is what asked for credentials. Its lease
   * is narrower than the session's, so the dialog says which of the two the
   * user is granting instead of showing one undifferentiated "credentials".
   */
  relocateScope?: string;
  onCancel: () => void;
  onSubmit: (username: string, password: string) => Promise<void>;
}) {
  const t = documentTranslator();
  const [username, setUsername] = useState(initialUsername);
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const dialogReference = useDialogKeyboard(() => {
    if (!submitting) onCancel();
  });

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    if (!username.trim() || !password || submitting) return;
    const transientPassword = password;
    setPassword("");
    setError(undefined);
    setSubmitting(true);
    try {
      await onSubmit(username.trim(), transientPassword);
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : t("credential.authFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  return createPortal(
    <div class="modal-backdrop" role="presentation">
      <section ref={dialogReference} class="modal credential-dialog" role="dialog" aria-modal="true" aria-labelledby="credential-title" tabIndex={-1}>
        <header class="modal__header">
          <span class="modal__icon"><Icon name="key" /></span>
          <div>
            <h2 id="credential-title">
              {t(relocateScope ? "credential.relocateTitle" : "credential.title")}
            </h2>
          </div>
        </header>
        <form class="credential-dialog__form" onSubmit={(event) => void submit(event)}>
          <div class="credential-dialog__fields">
          <dl class="credential-dialog__scope" data-testid="credential-scope">
            <div>
              <dt>{t("credential.scopeRepository")}</dt>
              <dd><code>{repositoryRoot || t("credential.scopeRepositoryUnknown")}</code></dd>
            </div>
            <div>
              <dt>{t("credential.scopeStorage")}</dt>
              <dd data-testid="credential-storage-scope">
                {t(relocateScope ? "credential.storageRelocate" : "credential.storageSession")}
              </dd>
            </div>
            {relocateScope ? (
              <div>
                <dt>{t("credential.scopeDestination")}</dt>
                <dd><code>{relocateScope}</code></dd>
              </div>
            ) : null}
          </dl>
          <label class="form-field form-field--wide">
            <span>{t("credential.username")}</span>
            <input
              value={username}
              autoComplete="username"
              disabled={submitting}
              onInput={(event) => setUsername(event.currentTarget.value)}
            />
          </label>
          <label class="form-field form-field--wide">
            <span>{t("credential.password")}</span>
            <input
              type="password"
              value={password}
              autoComplete="current-password"
              disabled={submitting}
              onInput={(event) => setPassword(event.currentTarget.value)}
            />
          </label>
          {error ? <p class="credential-dialog__error" role="alert"><Icon name="error" />{error}</p> : null}
          </div>
          <footer class="modal__footer">
            <Button type="button" disabled={submitting} onClick={onCancel}>{t("common.cancel")}</Button>
            <Button type="submit" tone="primary" disabled={submitting || !username.trim() || !password} icon="key">
              {submitting ? <Spinner label={t("credential.saving")} /> : t(relocateScope ? "credential.useForRelocate" : "credential.useForSession")}
            </Button>
          </footer>
        </form>
      </section>
    </div>,
    document.body,
  );
}
