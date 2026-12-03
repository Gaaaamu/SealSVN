import sealGuideUrl from "../../../brand/sealsvn/ui/seal-512.png";
import { version as appVersion } from "../../../package.json";
import type { SvnEnvironment } from "../types";
import { documentTranslator, PRODUCT_DISPLAY_NAME } from "../i18n";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { Button, IconButton } from "./primitives";
import { SvnEnvironmentPanel } from "./SvnEnvironmentPanel";

export function AboutPage({
  environment,
  refreshing,
  onRefresh,
  onClose,
}: {
  environment: SvnEnvironment;
  refreshing: boolean;
  onRefresh: () => void;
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
          <SvnEnvironmentPanel id="about-svn-environment" environment={environment} refreshing={refreshing} onRefresh={onRefresh} />
        </div>
        <footer class="about-page__footer">
          <Button onClick={onClose}>{t("about.close")}</Button>
        </footer>
      </section>
    </div>
  );
}
