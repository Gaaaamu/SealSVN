import { useState } from "preact/hooks";
import type { SvnEnvironment } from "../types";
import { documentTranslator } from "../i18n";
import type { MessageKey } from "../i18n/types";
import { Button, Icon, IconButton } from "./primitives";

interface InstallChoice {
  id: string;
  titleKey: MessageKey;
  detailKey: MessageKey;
  command: string;
}

const SLIKSVN_DOWNLOAD_COMMAND = 'Start-Process "https://sliksvn.com/download/"';
const TORTOISE_DOWNLOAD_COMMAND = 'Start-Process "https://tortoisesvn.net/downloads.html"';
const TORTOISE_WINGET_COMMAND = "winget install --id TortoiseSVN.TortoiseSVN --exact --source winget --interactive --force";

function installChoices(environment: SvnEnvironment): InstallChoice[] {
  const tortoiseNeedsCli = environment.clients.some((client) => (
    client.kind === "tortoise-svn" && !client.cliAvailable
  ));
  const choices: InstallChoice[] = [];
  if (tortoiseNeedsCli) {
    choices.push(environment.packageManagers.includes("winget")
      ? {
          id: "tortoise-winget",
          titleKey: "about.install.tortoiseTitle",
          detailKey: "about.install.tortoiseDetail",
          command: TORTOISE_WINGET_COMMAND,
        }
      : {
          id: "tortoise-download",
          titleKey: "about.install.tortoiseTitle",
          detailKey: "about.install.tortoiseDownloadDetail",
          command: TORTOISE_DOWNLOAD_COMMAND,
        });
  }
  if (environment.packageManagers.includes("scoop")) {
    choices.push({
      id: "sliksvn-scoop",
      titleKey: "about.install.scoopTitle",
      detailKey: "about.install.standaloneDetail",
      command: "scoop install sliksvn",
    });
  }
  if (environment.packageManagers.includes("chocolatey")) {
    choices.push({
      id: "sliksvn-chocolatey",
      titleKey: "about.install.chocolateyTitle",
      detailKey: "about.install.standaloneDetail",
      command: "choco install sliksvn -y",
    });
  }
  choices.push({
    id: "sliksvn-download",
    titleKey: "about.install.downloadTitle",
    detailKey: "about.install.downloadDetail",
    command: SLIKSVN_DOWNLOAD_COMMAND,
  });
  return choices;
}

export function SvnEnvironmentPanel({
  id,
  environment,
  refreshing,
  onRefresh,
}: {
  id: string;
  environment: SvnEnvironment;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const t = documentTranslator();
  const [copiedChoice, setCopiedChoice] = useState<string>();
  const tortoiseNeedsCli = environment.clients.some((client) => (
    client.kind === "tortoise-svn" && !client.cliAvailable
  ));
  const copyCommand = async (choice: InstallChoice) => {
    try {
      await navigator.clipboard.writeText(choice.command);
      setCopiedChoice(choice.id);
    } catch {
      setCopiedChoice("failed");
    }
  };
  if (environment.status === "ready") {
    // A working svn.exe needs no attention, so it stays a single quiet line.
    return (
      <section class="svn-environment-ready" aria-label={t("about.status.readyTitle")}>
        <Icon name="pass-filled" />
        <span>{t("about.status.readyBody", { version: environment.svnVersion ?? "" })}</span>
        <span class="svn-environment-ready__path" title={environment.svnExecutable}>{environment.svnExecutable}</span>
        <IconButton
          icon={refreshing ? "loading" : "refresh"}
          label={t("about.refresh")}
          disabled={refreshing}
          aria-busy={refreshing || undefined}
          onClick={onRefresh}
        />
      </section>
    );
  }
  return (
    <section class={`svn-environment svn-environment--${environment.status}`} aria-labelledby={`${id}-title`}>
      <header class="svn-environment__status">
        <span class="svn-environment__status-icon">
          <Icon name={environment.status === "unusable" ? "warning" : "terminal"} />
        </span>
        <div>
          <h3 id={`${id}-title`}>{t(`about.status.${environment.status}Title`)}</h3>
          <p>{t(`about.status.${environment.status}Body`)}</p>
        </div>
        <Button compact icon="refresh" loading={refreshing} disabled={refreshing} onClick={onRefresh}>
          {t("about.refresh")}
        </Button>
      </header>
      {environment.clients.length ? (
        <p class="svn-environment__detected">
          {t("about.detectedClients", { clients: environment.clients.map((client) => client.name).join("、") })}
        </p>
      ) : null}
      <section class="svn-environment__install" aria-labelledby={`${id}-install-title`}>
        <h3 id={`${id}-install-title`}>
          {t(tortoiseNeedsCli ? "about.install.repairTitle" : "about.install.standardTitle")}
        </h3>
        <div class="svn-environment__choices">
          {installChoices(environment).map((choice) => (
            <article key={choice.id} class="svn-install-choice">
              <div>
                <strong>{t(choice.titleKey)}</strong>
                <small>{t(choice.detailKey)}</small>
              </div>
              <code>{choice.command}</code>
              <Button compact icon={copiedChoice === choice.id ? "check" : copiedChoice === "failed" ? "error" : "copy"} onClick={() => void copyCommand(choice)}>
                {t(copiedChoice === choice.id ? "about.copied" : copiedChoice === "failed" ? "about.copyFailed" : "about.copy")}
              </Button>
            </article>
          ))}
        </div>
      </section>
    </section>
  );
}
