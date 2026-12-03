import { readFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_LOCALE, isLocale, type Locale } from "../../server/src/locale.js";
import { defaultUiPreferenceFilePath } from "../../server/src/ui-preferences.js";

export type ReadTextFile = (filePath: string) => Promise<string>;

const readTextFile: ReadTextFile = (filePath) => readFile(filePath, "utf8");

function localePreferenceFilePath(preferencesFilePath: string): string {
  const parsed = path.parse(preferencesFilePath);
  return path.join(parsed.dir, `${parsed.name}.locale${parsed.ext || ".json"}`);
}

async function readJson(filePath: string, reader: ReadTextFile): Promise<unknown | undefined> {
  try {
    return JSON.parse(await reader(filePath)) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Desktop startup can only read the non-sensitive UI locale. A missing, legacy,
 * or corrupt preference must never prevent the workbench from opening.
 */
export async function readDesktopLocale(
  preferencesFilePath = defaultUiPreferenceFilePath(),
  reader: ReadTextFile = readTextFile,
): Promise<Locale> {
  const storedLocale = await readJson(localePreferenceFilePath(preferencesFilePath), reader);
  if (isLocale(storedLocale)) return storedLocale;
  const legacy = await readJson(preferencesFilePath, reader);
  if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) return DEFAULT_LOCALE;
  const candidate = (legacy as { locale?: unknown }).locale;
  return isLocale(candidate) ? candidate : DEFAULT_LOCALE;
}
