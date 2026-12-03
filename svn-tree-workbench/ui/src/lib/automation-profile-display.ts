import type { AutomationProfile } from "../types.js";

export interface DisplayedAutomationProfile {
  profile: AutomationProfile;
  displayLabel: string;
}

function displayExtension(extension: AutomationProfile["extension"]): string {
  return extension.replace(/^\./, "").toUpperCase();
}

export function describeAutomationProfiles(
  profiles: readonly AutomationProfile[],
): DisplayedAutomationProfile[] {
  const totalsByLabel = new Map<string, number>();
  for (const profile of profiles) {
    totalsByLabel.set(profile.label, (totalsByLabel.get(profile.label) ?? 0) + 1);
  }

  const ordinalsByLabel = new Map<string, number>();
  return profiles.map((profile) => {
    const total = totalsByLabel.get(profile.label) ?? 1;
    if (total === 1) return { profile, displayLabel: profile.label };

    const ordinal = (ordinalsByLabel.get(profile.label) ?? 0) + 1;
    ordinalsByLabel.set(profile.label, ordinal);
    return {
      profile,
      displayLabel: `${profile.label} · ${displayExtension(profile.extension)} · ${ordinal}/${total}`,
    };
  });
}
