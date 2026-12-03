import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_LOCALE, isLocale, type Locale } from "./locale.js";

export interface UiPreferences {
  workingCopyDiffVisible: boolean;
  revisionDiffVisible: boolean;
  locale: Locale;
  /** Check GitHub for a newer release when the workbench opens. */
  updateCheckEnabled: boolean;
}

export type UiPreferenceKey = keyof UiPreferences;
export type UiPreferenceValue = UiPreferences[UiPreferenceKey];

export const DEFAULT_UI_PREFERENCES: Readonly<UiPreferences> = Object.freeze({
  workingCopyDiffVisible: false,
  revisionDiffVisible: false,
  locale: DEFAULT_LOCALE,
  updateCheckEnabled: true,
});

const UI_PREFERENCE_KEYS = new Set<UiPreferenceKey>([
  "workingCopyDiffVisible",
  "revisionDiffVisible",
  "locale",
  "updateCheckEnabled",
]);

export function isUiPreferenceKey(value: unknown): value is UiPreferenceKey {
  return typeof value === "string" && UI_PREFERENCE_KEYS.has(value as UiPreferenceKey);
}

export function isUiPreferenceValue(key: UiPreferenceKey, value: unknown): value is UiPreferenceValue {
  return key === "locale" ? isLocale(value) : typeof value === "boolean";
}

export function defaultUiPreferenceFilePath(): string {
  const stateOverride = process.env.SVN_TREE_WORKBENCH_STATE_DIR;
  if (stateOverride) return path.join(path.resolve(stateOverride), "ui-preferences.json");
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "SVN Tree Workbench", "ui-preferences.json");
}

function parsePreferences(value: unknown): UiPreferences {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...DEFAULT_UI_PREFERENCES };
  const candidate = value as Partial<Record<UiPreferenceKey, unknown>>;
  return {
    workingCopyDiffVisible:
      typeof candidate.workingCopyDiffVisible === "boolean"
        ? candidate.workingCopyDiffVisible
        : DEFAULT_UI_PREFERENCES.workingCopyDiffVisible,
    revisionDiffVisible:
      typeof candidate.revisionDiffVisible === "boolean"
        ? candidate.revisionDiffVisible
        : DEFAULT_UI_PREFERENCES.revisionDiffVisible,
    locale: isLocale(candidate.locale) ? candidate.locale : DEFAULT_UI_PREFERENCES.locale,
    updateCheckEnabled:
      typeof candidate.updateCheckEnabled === "boolean"
        ? candidate.updateCheckEnabled
        : DEFAULT_UI_PREFERENCES.updateCheckEnabled,
  };
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function preferenceFilePath(basePath: string, key: UiPreferenceKey): string {
  const parsed = path.parse(basePath);
  return path.join(parsed.dir, `${parsed.name}.${key}${parsed.ext || ".json"}`);
}

/**
 * Stores only non-sensitive, host-independent UI booleans. Repository paths,
 * session tokens, and SVN credentials are deliberately outside this schema.
 */
export class UiPreferenceStore {
  private pendingWrite: Promise<void> = Promise.resolve();

  constructor(private readonly filePath = defaultUiPreferenceFilePath()) {}

  async read(): Promise<UiPreferences> {
    await this.pendingWrite;
    return this.readFromDisk();
  }

  async set(key: UiPreferenceKey, value: UiPreferenceValue): Promise<UiPreferences> {
    let updated = { ...DEFAULT_UI_PREFERENCES };
    const write = this.pendingWrite.then(async () => {
      await this.writeToDisk(preferenceFilePath(this.filePath, key), value);
      updated = await this.readFromDisk();
    });
    this.pendingWrite = write.catch(() => undefined);
    await write;
    return updated;
  }

  private async readFromDisk(): Promise<UiPreferences> {
    const legacy = await this.readLegacyFile();
    const [workingCopyDiffVisible, revisionDiffVisible, updateCheckEnabled] = await Promise.all([
      this.readPreferenceFile("workingCopyDiffVisible"),
      this.readPreferenceFile("revisionDiffVisible"),
      this.readPreferenceFile("updateCheckEnabled"),
    ]);
    return {
      workingCopyDiffVisible: workingCopyDiffVisible ?? legacy.workingCopyDiffVisible,
      revisionDiffVisible: revisionDiffVisible ?? legacy.revisionDiffVisible,
      locale: await this.readLocalePreferenceFile() ?? legacy.locale,
      updateCheckEnabled: updateCheckEnabled ?? legacy.updateCheckEnabled,
    };
  }

  private async readLegacyFile(): Promise<UiPreferences> {
    try {
      return parsePreferences(JSON.parse(await readFile(this.filePath, "utf8")) as unknown);
    } catch (error) {
      if (isMissingFile(error) || error instanceof SyntaxError) return { ...DEFAULT_UI_PREFERENCES };
      throw error;
    }
  }

  private async readPreferenceFile(key: "workingCopyDiffVisible" | "revisionDiffVisible" | "updateCheckEnabled"): Promise<boolean | undefined> {
    try {
      const value = JSON.parse(await readFile(preferenceFilePath(this.filePath, key), "utf8")) as unknown;
      return typeof value === "boolean" ? value : undefined;
    } catch (error) {
      if (isMissingFile(error) || error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  private async readLocalePreferenceFile(): Promise<Locale | undefined> {
    try {
      const value = JSON.parse(await readFile(preferenceFilePath(this.filePath, "locale"), "utf8")) as unknown;
      return isLocale(value) ? value : undefined;
    } catch (error) {
      if (isMissingFile(error) || error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  private async writeToDisk(targetPath: string, value: UiPreferenceValue): Promise<void> {
    const directory = path.dirname(targetPath);
    await mkdir(directory, { recursive: true });
    const temporaryPath = path.join(directory, `.${path.basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporaryPath, `${JSON.stringify(value)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporaryPath, targetPath);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}
