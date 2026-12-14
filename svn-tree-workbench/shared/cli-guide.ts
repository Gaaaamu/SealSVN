import enUS from "../locales/en-US.json" with { type: "json" };
import zhCN from "../locales/zh-CN.json" with { type: "json" };
import packageMetadata from "../package.json" with { type: "json" };

export type GuideLocale = "zh-CN" | "en-US";
export const PORTABLE_CLI_FILENAME = packageMetadata.build.artifactName.replace("${version}", packageMetadata.version).replace("${ext}", "exe");
const executable = `.\\${PORTABLE_CLI_FILENAME}`;
const examples = {
  start: `${executable} --version\n${executable} health\n${executable} tools\n${executable} runtime\n${executable} guide --locale zh-CN`,
  input: `{ "path": "D:\\\\repo", "under": "Assets", "statuses": ["modified"] }\n\n${executable} call status --input .\\status.json`,
  mcp: `${executable} mcp-config --read-only`,
  skill: `${executable} skill install\n${executable} skill install --link "$env:USERPROFILE\\.claude\\skills"`,
};

export function cliGuide(locale: GuideLocale) {
  const copy = (locale === "zh-CN" ? zhCN : enUS).cliHelp;
  return {
    title: copy.title, intro: copy.intro,
    sections: (["start", "input", "prepare", "mcp", "skill", "lifecycle"] as const).map((id) => ({
      id, ...copy[id], code: id in examples ? examples[id as keyof typeof examples].replace("--locale zh-CN", `--locale ${locale}`) : undefined,
    })),
  };
}

export function cliGuideText(locale: GuideLocale): string {
  const guide = cliGuide(locale);
  return [guide.title, guide.intro, ...guide.sections.map((section) =>
    `${section.title}\n${section.body}${section.code ? `\n\n${section.code}` : ""}`)].join("\n\n") + "\n";
}
