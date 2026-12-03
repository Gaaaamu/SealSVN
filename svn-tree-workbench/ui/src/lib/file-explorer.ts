import type { ApiClient } from "../api";
import { documentTranslator } from "../i18n";

export async function revealLocalPath(api: ApiClient, path: string, onNotice: (message: string, tone?: "success" | "error") => void): Promise<void> {
  const t = documentTranslator();
  try {
    const result = await api.revealPath(path);
    if (result.usedParent) onNotice(t("explorer.openedParent", { path: result.path }));
  } catch {
    onNotice(t("explorer.failed"), "error");
  }
}
