import { describeAutomationProfiles } from "../lib/automation-profile-display";
import { operationJobStatusPresentation } from "../lib/operation-feedback";
import type { AutomationProfileList, OperationJobSnapshot } from "../types";
import { documentTranslator } from "../i18n";
import { ActionMenu, Icon } from "./primitives";

export interface AutomationLauncherProps {
  profiles: AutomationProfileList;
  disabled: boolean;
  busy: boolean;
  feedbackJob?: OperationJobSnapshot;
  onRun: () => void;
  onOpenOutput: () => void;
  onAdd: () => void;
  onRunProfile: (profileId: string) => void;
  onSetDefault: (profileId: string) => void;
  onEdit: (profileId: string) => void;
  onRemove: (profileId: string) => void;
}

export function AutomationLauncher({
  profiles,
  disabled,
  busy,
  feedbackJob,
  onRun,
  onOpenOutput,
  onAdd,
  onRunProfile,
  onSetDefault,
  onEdit,
  onRemove,
}: AutomationLauncherProps) {
  const t = documentTranslator();
  const displayedProfiles = describeAutomationProfiles(profiles.profiles);
  const defaultProfile = displayedProfiles.find(({ profile }) => profile.id === profiles.defaultProfileId);
  const actionDisabled = disabled || busy;
  const outputPresentation = feedbackJob
    ? operationJobStatusPresentation(feedbackJob.kind, feedbackJob.state)
    : undefined;
  const outputRunning = outputPresentation?.tone === "running";
  const displayedIcon = outputPresentation?.icon ?? (busy ? "loading" : "play");
  const displayedLabel = outputPresentation ? t("automation.output") : t("automation.run");
  const outputStatus = outputPresentation
    ? t("job.status", { operation: t(outputPresentation.operationKey), state: t(outputPresentation.stateKey) })
    : undefined;
  const buttonTitle = outputPresentation
    ? t("automation.outputTitle", { status: outputStatus! })
    : defaultProfile ? t("automation.runProfile", { name: defaultProfile.displayLabel }) : t("automation.chooseScript");
  const menuItems = [
    { id: "add-script", label: t("automation.addScript"), icon: "add", disabled: actionDisabled, onSelect: onAdd },
    ...displayedProfiles.map(({ profile, displayLabel }, index) => ({
      id: `run-profile:${profile.id}`,
      label: t("automation.runProfile", { name: displayLabel }),
      icon: "play",
      disabled: actionDisabled,
      separatorBefore: index === 0,
      onSelect: () => onRunProfile(profile.id),
    })),
    ...(defaultProfile ? [
      {
        id: `edit-profile:${defaultProfile.profile.id}`,
        label: t("automation.editScript", { name: defaultProfile.displayLabel }),
        icon: "edit",
        disabled: actionDisabled,
        separatorBefore: true,
        onSelect: () => onEdit(defaultProfile.profile.id),
      },
      ...displayedProfiles
        .filter(({ profile }) => profile.id !== defaultProfile.profile.id)
        .map(({ profile, displayLabel }) => ({
          id: `set-default-profile:${profile.id}`,
          label: t("automation.makeDefault", { name: displayLabel }),
          icon: "check",
          disabled: actionDisabled,
          onSelect: () => onSetDefault(profile.id),
        })),
      {
        id: `remove-profile:${defaultProfile.profile.id}`,
        label: t("automation.removeScript", { name: defaultProfile.displayLabel }),
        icon: "trash",
        tone: "danger" as const,
        disabled: actionDisabled,
        onSelect: () => onRemove(defaultProfile.profile.id),
      },
    ] : []),
  ];
  return (
    <div class="app-toolbar__automation">
      <button
        type="button"
        data-testid="automation-primary-action"
        class={`app-toolbar__automation-run${busy || outputRunning ? " app-toolbar__automation-run--busy" : ""}${outputPresentation ? ` app-toolbar__automation-run--${outputPresentation.tone}` : ""}`}
        disabled={outputPresentation ? false : actionDisabled}
        aria-busy={outputRunning || (!outputPresentation && busy) || undefined}
        aria-label={outputPresentation ? t("automation.showOutput") : undefined}
        title={buttonTitle}
        onClick={outputPresentation ? onOpenOutput : onRun}
      >
        <Icon name={displayedIcon} />
        <span>{displayedLabel}</span>
      </button>
      <ActionMenu label={t("automation.options")} icon="ellipsis" items={menuItems} compact iconOnly align="end" />
    </div>
  );
}
