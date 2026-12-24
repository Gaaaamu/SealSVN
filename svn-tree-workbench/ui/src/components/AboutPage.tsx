import sealGuideUrl from "../../../brand/sealsvn/ui/seal-512.png";
import { version as appVersion } from "../../../package.json";
import type { DesktopInstallState, SvnEnvironment, UpdateStatus } from "../types";
import { documentTranslator, PRODUCT_DISPLAY_NAME } from "../i18n";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { Button, Icon, IconButton } from "./primitives";
import { SvnEnvironmentPanel } from "./SvnEnvironmentPanel";

export interface AboutInstallProps {
  state: DesktopInstallState;
  onDownload: () => void;
  onCancel: () => void;
  onRestart: () => void;
}

export interface AboutUpdateProps {
  status: UpdateStatus | undefined;
  checking: boolean;
  automatic: boolean;
  openFailed: boolean;
  onCheck: () => void;
  onOpenDownload: () => void;
  onAutomaticChange: (enabled: boolean) => void;
  /** In-app download and install; absent where only the release page can help. */
  install?: AboutInstallProps | undefined;
}

const INSTALL_FAILURE_KEY = {
  network: "about.update.downloadFailed",
  verify: "about.update.verifyFailed",
  unavailable: "about.update.unavailable",
} as const;

/** Release status in one quiet block: what is known, a manual check, and the startup switch. */
export function AboutUpdateSection({ status, checking, automatic, openFailed, onCheck, onOpenDownload, onAutomaticChange, install }: AboutUpdateProps) {
  const t = documentTranslator();
  const available = Boolean(status?.available && status.latestVersion && !checking);
  const phase = install?.state.phase;
  const installState = install?.state;
  const downloading = installState?.phase === "downloading" ? installState : undefined;
  const readyVersion = installState?.phase === "ready" || installState?.phase === "installing" ? installState.version : undefined;
  const percent = downloading && downloading.total > 0 ? Math.floor((downloading.received / downloading.total) * 100) : 0;
  const message = checking
    ? t("about.update.checking")
    : readyVersion
      ? t("about.update.ready", { version: readyVersion })
      : downloading
        ? t("about.update.downloading", { version: status?.latestVersion ?? "", percent: String(percent) })
        : status?.available && status.latestVersion
          ? t("about.update.available", { version: status.latestVersion })
          : status?.failed
            ? t("about.update.failed")
            : status?.checkedAt
              ? t("about.update.upToDate")
              : t("about.update.notChecked");
  const icon = checking || downloading ? "loading" : status?.available || readyVersion ? "arrow-circle-up" : status?.failed ? "warning" : status?.checkedAt ? "pass-filled" : "info";
  const busy = Boolean(downloading || phase === "installing");
  // Without an in-app way forward, the release page always stays within reach.
  const checkFailed = Boolean(status?.failed && !status.available);
  const installFailure = installState?.phase === "failed" ? INSTALL_FAILURE_KEY[installState.code] : undefined;
  return (
    <section class="about-update" aria-label={t("about.update.title")}>
      <p class={`about-update__status${(available || readyVersion) && !checking ? " about-update__status--available" : ""}`} role="status">
        <Icon name={icon} />
        <span>{message}</span>
      </p>
      <div class="about-update__actions">
        {install && readyVersion ? (
          <Button tone="primary" compact icon="debug-restart" disabled={phase === "installing"} loading={phase === "installing"} onClick={install.onRestart}>{t("about.update.restart")}</Button>
        ) : install && downloading ? (
          <Button compact onClick={install.onCancel}>{t("about.update.cancel")}</Button>
        ) : install && available ? (
          <Button tone="primary" compact icon="cloud-download" onClick={install.onDownload}>{t("about.update.install")}</Button>
        ) : null}
        {checkFailed || (available && (!install || installFailure)) ? (
          <Button tone={available && !install ? "primary" : "default"} compact icon="link-external" onClick={onOpenDownload}>{t("about.update.download")}</Button>
        ) : null}
        <Button compact disabled={checking || busy} loading={checking} onClick={onCheck}>{t("about.update.checkNow")}</Button>
      </div>
      {downloading ? (
        <progress class="about-update__progress" max={downloading.total || 1} value={downloading.received} aria-label={message} />
      ) : null}
      {installFailure ? <p class="about-update__error" role="alert">{t(installFailure)}</p> : null}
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
