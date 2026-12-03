import { useState } from "preact/hooks";
import { cliGuide, cliGuideText } from "../../../shared/cli-guide.js";
import { documentLocale, documentTranslator } from "../i18n";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { Button } from "./primitives";

export function CliHelpPage({ onClose }: { onClose: () => void }) {
  const t = documentTranslator();
  const locale = documentLocale();
  const guide = cliGuide(locale);
  const dialogReference = useDialogKeyboard(onClose);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    try { await navigator.clipboard.writeText(cliGuideText(locale)); setCopyState("copied"); }
    catch { setCopyState("failed"); }
  };
  return (
    <div class="modal-backdrop" role="presentation">
      <section ref={dialogReference} class="modal cli-help" role="dialog" aria-modal="true" aria-labelledby="cli-help-title" tabIndex={-1}>
        <header class="cli-help__header"><h2 id="cli-help-title">{guide.title}</h2><p>{guide.intro}</p></header>
        <div class="cli-help__body" tabIndex={0} aria-label={guide.title}>
          {guide.sections.map((section) => <section key={section.id}>
            <h3>{section.title}</h3>
            {section.body.split("\n").map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
            {section.code ? <pre>{section.code}</pre> : null}
          </section>)}
        </div>
        <footer class="cli-help__footer">
          <Button onClick={() => void copy()}>{t(copyState === "copied" ? "cliHelp.copied" : "cliHelp.copy")}</Button>
          <span role="status">{copyState === "failed" ? t("cliHelp.copyFailed") : ""}</span>
          <Button data-dialog-initial-focus onClick={onClose}>{t("about.close")}</Button>
        </footer>
      </section>
    </div>
  );
}
