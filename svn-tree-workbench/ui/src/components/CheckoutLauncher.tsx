import sealGuideUrl from "../../../brand/sealsvn/ui/seal-512.png";
import type { SvnEnvironment } from "../types";
import { documentTranslator, PRODUCT_DISPLAY_NAME } from "../i18n";
import { Icon } from "./primitives";
import { SvnEnvironmentPanel } from "./SvnEnvironmentPanel";

export function CheckoutLauncher({
  environment,
  refreshingEnvironment,
  readOnly,
  selecting,
  onRefreshEnvironment,
  onOpenExisting,
  onCheckout,
}: {
  environment: SvnEnvironment;
  refreshingEnvironment: boolean;
  basePath: string;
  readOnly: boolean;
  selecting: boolean;
  onRefreshEnvironment: () => void;
  onOpenExisting: () => void;
  onCheckout: () => void;
}) {
  const t = documentTranslator();
  if (environment.status !== "ready") {
    return (
      <div class="svn-setup-launcher">
        <img src={sealGuideUrl} alt={t("about.sealAlt", { productName: PRODUCT_DISPLAY_NAME })} />
        <SvnEnvironmentPanel
          id="launcher-svn-environment"
          environment={environment}
          refreshing={refreshingEnvironment}
          onRefresh={onRefreshEnvironment}
        />
      </div>
    );
  }
  return (
    <div class="checkout-launcher">
      <Icon name="checkout" /><h1>{t("shell.checkoutLauncher.title")}</h1>
      <div class="checkout-launcher__actions">
        <button class="button button--primary" disabled={selecting} onClick={onOpenExisting}>
          <Icon name="working-copy" /><span>{selecting ? t("shell.checkoutLauncher.opening") : t("shell.checkoutLauncher.openExisting")}</span>
        </button>
        <button class="button button--default" disabled={readOnly} onClick={onCheckout}>
          <Icon name="cloud-download" /><span>{t("shell.checkoutLauncher.start")}</span>
        </button>
      </div>
    </div>
  );
}
