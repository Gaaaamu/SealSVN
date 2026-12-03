import sealGuideUrl from "../../../brand/sealsvn/ui/seal-512.png";
import { version as appVersion } from "../../../package.json";
import type { SvnEnvironment, UpdateStatus } from "../types";
import { documentTranslator, PRODUCT_DISPLAY_NAME } from "../i18n";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { Button, Icon, IconButton } from "./primitives";
import { SvnEnvironmentPanel } from "./SvnEnvironmentPanel";

export interface AboutUpdateProps {
  status: UpdateStatus | undefined;
  checking: boolean;
  automatic: boolean;
  openFailed: boolean;
  onCheck: () => void;
  onOpenDownload: () => void;
  onAutomaticChange: (enabled: boolean) => void;
}

/** Release status in one quiet block: what is known, a manual check, and the startup switch. */
export function AboutUpdateSection({ status, checking, automatic, openFailed, onCheck, onOpenDownload, onAutomaticChange }: AboutUpdateProps) {
  const t = documentTranslator();
  const message = checking
    ? t("about.update.checking")
    : status?.available && status.latestVersion
      ? t("about.update.available", { version: status.latestVersion })
      : status?.failed
        ? t("about.update.failed")
        : status?.checkedAt
          ? t("about.update.upToDate")
          : t("about.update.notChecked");
  const icon = checking ? "loading" : status?.available ? "arrow-circle-up" : status?.failed ? "warning" : status?.checkedAt ? "pass-filled" : "info";
  return (
    <section class="about-update" aria-label={t("about.update.title")}>
      <p class={`about-update__status${status?.available && !checking ? " about-update__status--available" : ""}`} role="status">
        <Icon name={icon} />
        <span>{message}</span>
      </p>
      <div class="about-update__actions">
        {status?.available && !checking ? (
          <Button tone="primary" compact icon="link-external" onClick={onOpenDownload}>{t("about.update.download")}</Button>
        ) : null}
        <Button compact disabled={checking} loading={checking} onClick={onCheck}>{t("about.update.checkNow")}</Button>
      </div>
      {openFailed ? <p class="about-update__error" role="alert">{t("about.update.openFailed")}</p> : null}
      <label class="about-update__automatic">
        <input type="checkbox" checked={automatic} onChange={(event) => onAutomaticChange(event.currentTarget.checked)} />
        <span>{t("about.update.automatic")}</span>
      </label>
    </section>
  );
}

export function AboutPage({
  environment,
  refreshing,
  onRefresh,
  update,
  onClose,
}: {
  environment: SvnEnvironment;
  refreshing: boolean;
  onRefresh: () => void;
  update: AboutUpdateProps;
  onClose: () => void;
}) {
  const t = documentTranslator();
  const dialogReference = useDialogKeyboard(onClose);
  return (
    <div class="modal-backdrop about-page-backdrop" role="presentation">
      <section
        ref={dialogReference}
        class="modal about-page"
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-page-title"
        tabIndex={-1}
      >
        <IconButton
          className="about-page__close"
          data-dialog-initial-focus
          icon="close"
          label={t("about.close")}
          onClick={onClose}
        />
        <div class="about-page__scroll">
          <header class="about-page__hero">
            <img
              class="about-page__brand-mark"
              src={sealGuideUrl}
              alt={t("about.sealAlt", { productName: PRODUCT_DISPLAY_NAME })}
            />
            <div class="about-page__hero-copy">
              <h2 id="about-page-title">{t("about.title", { productName: PRODUCT_DISPLAY_NAME })}</h2>
              <p class="about-page__version">{t("about.appVersion", { version: appVersion })}</p>
            </div>
          </header>
          <AboutUpdateSection {...update} />
          <SvnEnvironmentPanel id="about-svn-environment" environment={environment} refreshing={refreshing} onRefresh={onRefresh} />
        </div>
        <footer class="about-page__footer">
          <Button onClick={onClose}>{t("about.close")}</Button>
        </footer>
      </section>
    </div>
  );
}
