import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { withLocalStateLock } from "./local-state-lock.js";
import { canonicalizePath } from "./path-security.js";
import { defaultWorkingCopyRegistryDirectory } from "./working-copy-registry.js";

const PROFILE_FILE_PATTERN = /^wc_[a-f0-9]{24}\.json$/u;
const MAX_LABEL_LENGTH = 120;
const PROFILE_LOCK_TIMEOUT_MS = 5_000;

export const AUTOMATION_SCRIPT_EXTENSIONS = [".cmd", ".bat", ".ps1", ".exe"] as const;
export type AutomationScriptExtension = (typeof AUTOMATION_SCRIPT_EXTENSIONS)[number];

export interface AutomationProfile {
  id: string;
  label: string;
  scriptPath: string;
  extension: AutomationScriptExtension;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
}

export interface AutomationProfileSummary extends Omit<AutomationProfile, "scriptPath"> {}

export interface AutomationProfileList {
  defaultProfileId?: string;
  profiles: AutomationProfileSummary[];
}

interface StoredAutomationProfiles {
  version: 1;
  workingCopyId: string;
  defaultProfileId?: string;
  profiles: AutomationProfile[];
}

export class AutomationProfileNotFoundError extends Error {
  constructor() {
    super("The automation script profile was not found for this working copy.");
    this.name = "AutomationProfileNotFoundError";
  }
}

export class AutomationProfileStoreBusyError extends Error {
  constructor() {
    super("Automation profiles are busy in another SVN Tree Workbench process.");
    this.name = "AutomationProfileStoreBusyError";
  }
}

function automationStateDirectory(): string {
  return path.join(path.dirname(defaultWorkingCopyRegistryDirectory()), "automation");
}

function isWorkingCopyId(value: string): boolean {
  return /^wc_[a-f0-9]{24}$/u.test(value);
}

function normalizeExtension(value: string): AutomationScriptExtension | undefined {
  const extension = path.extname(value).toLowerCase();
  return (AUTOMATION_SCRIPT_EXTENSIONS as readonly string[]).includes(extension)
    ? extension as AutomationScriptExtension
    : undefined;
}

function normalizedLabel(value: string, fallback: string): string {
  const candidate = value.trim();
  if (!candidate || candidate.length > MAX_LABEL_LENGTH || /[\u0000-\u001f\u007f]/u.test(candidate)) {
    return fallback;
  }
  return candidate;
}

function defaultLabel(scriptPath: string): string {
  const baseName = path.basename(scriptPath, path.extname(scriptPath));
  return normalizedLabel(baseName, "Automation script");
}

function profileFilePath(directory: string, workingCopyId: string): string {
  if (!isWorkingCopyId(workingCopyId)) throw new Error("Automation profile working-copy ID is invalid.");
  return path.join(directory, `${workingCopyId}.json`);
}

function summary(profile: AutomationProfile): AutomationProfileSummary {
  const { scriptPath: _scriptPath, ...safeProfile } = profile;
  return safeProfile;
}

function profileList(state: StoredAutomationProfiles): AutomationProfileList {
  return {
    ...(state.defaultProfileId ? { defaultProfileId: state.defaultProfileId } : {}),
    profiles: state.profiles.map(summary),
  };
}

function normalizeStoredProfile(value: unknown): AutomationProfile | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Partial<AutomationProfile>;
  if (
    typeof candidate.id !== "string"
    || !/^[a-f0-9-]{36}$/u.test(candidate.id)
    || typeof candidate.scriptPath !== "string"
    || !path.isAbsolute(candidate.scriptPath)
    || typeof candidate.createdAt !== "string"
    || typeof candidate.updatedAt !== "string"
  ) {
    return undefined;
  }
  const extension = normalizeExtension(candidate.scriptPath);
  if (!extension) return undefined;
  return {
    id: candidate.id,
    label: normalizedLabel(typeof candidate.label === "string" ? candidate.label : "", defaultLabel(candidate.scriptPath)),
    scriptPath: path.resolve(candidate.scriptPath),
    extension,
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt,
    ...(typeof candidate.lastRunAt === "string" ? { lastRunAt: candidate.lastRunAt } : {}),
  };
}

async function validateScriptPath(input: string): Promise<{ scriptPath: string; extension: AutomationScriptExtension }> {
  if (!path.isAbsolute(input)) throw new Error("Automation scripts must be selected as absolute files.");
  const scriptPath = path.resolve(input);
  const extension = normalizeExtension(scriptPath);
  if (!extension) {
    throw new Error(`Automation scripts must use ${AUTOMATION_SCRIPT_EXTENSIONS.join(", ")}.`);
  }
  let metadata;
  try {
    metadata = await stat(scriptPath);
  } catch {
    throw new Error("The selected automation script file is no longer available.");
  }
  if (!metadata.isFile()) throw new Error("Automation scripts must be regular files.");
  return { scriptPath, extension };
}

export class AutomationProfileStore {
  private readonly pendingMutations = new Map<string, Promise<void>>();

  constructor(private readonly directory = automationStateDirectory()) {}

  async list(workingCopyId: string): Promise<AutomationProfileList> {
    return profileList(await this.read(workingCopyId));
  }

  async get(workingCopyId: string, profileId?: string): Promise<AutomationProfile> {
    const state = await this.read(workingCopyId);
    const resolvedId = profileId ?? state.defaultProfileId;
    const profile = resolvedId ? state.profiles.find((entry) => entry.id === resolvedId) : undefined;
    if (!profile) throw new AutomationProfileNotFoundError();
    return { ...profile };
  }

  async add(workingCopyId: string, selectedPath: string): Promise<AutomationProfileList> {
    const { scriptPath, extension } = await validateScriptPath(selectedPath);
    return this.queueMutation(workingCopyId, async () => {
      const state = await this.read(workingCopyId);
      const identityPath = process.platform === "win32" ? scriptPath.toLocaleLowerCase("en-US") : scriptPath;
      const existing = state.profiles.find((profile) => (
        (process.platform === "win32" ? profile.scriptPath.toLocaleLowerCase("en-US") : profile.scriptPath) === identityPath
      ));
      if (existing) {
        state.defaultProfileId = existing.id;
        await this.write(state);
        return profileList(state);
      }
      const now = new Date().toISOString();
      const profile: AutomationProfile = {
        id: randomUUID(),
        label: defaultLabel(scriptPath),
        scriptPath,
        extension,
        createdAt: now,
        updatedAt: now,
      };
      state.profiles.push(profile);
      state.defaultProfileId = profile.id;
      await this.write(state);
      return profileList(state);
    });
  }

  async setDefault(workingCopyId: string, profileId: string): Promise<AutomationProfileList> {
    return this.queueMutation(workingCopyId, async () => {
      const state = await this.read(workingCopyId);
      if (!state.profiles.some((profile) => profile.id === profileId)) throw new AutomationProfileNotFoundError();
      state.defaultProfileId = profileId;
      await this.write(state);
      return profileList(state);
    });
  }

  async rename(workingCopyId: string, profileId: string, label: string): Promise<AutomationProfileList> {
    return this.queueMutation(workingCopyId, async () => {
      const state = await this.read(workingCopyId);
      const profile = state.profiles.find((entry) => entry.id === profileId);
      if (!profile) throw new AutomationProfileNotFoundError();
      const nextLabel = normalizedLabel(label, "");
      if (!nextLabel) throw new Error("Automation script names must be between 1 and 120 visible characters.");
      profile.label = nextLabel;
      profile.updatedAt = new Date().toISOString();
      await this.write(state);
      return profileList(state);
    });
  }

  async remove(workingCopyId: string, profileId: string): Promise<AutomationProfileList> {
    return this.queueMutation(workingCopyId, async () => {
      const state = await this.read(workingCopyId);
      const profileIndex = state.profiles.findIndex((entry) => entry.id === profileId);
      if (profileIndex < 0) throw new AutomationProfileNotFoundError();
      state.profiles.splice(profileIndex, 1);
      if (state.defaultProfileId === profileId) {
        const nextDefault = state.profiles[0]?.id;
        if (nextDefault) state.defaultProfileId = nextDefault;
        else delete state.defaultProfileId;
      }
      await this.write(state);
      return profileList(state);
    });
  }

  async markRun(workingCopyId: string, profileId: string): Promise<boolean> {
    return this.queueMutation(workingCopyId, async () => {
      const state = await this.read(workingCopyId);
      const profile = state.profiles.find((entry) => entry.id === profileId);
      if (!profile) return false;
      profile.lastRunAt = new Date().toISOString();
      await this.write(state);
      return true;
    });
  }

  async revalidate(profile: AutomationProfile): Promise<AutomationProfile> {
    const validated = await validateScriptPath(profile.scriptPath);
    if (validated.extension !== profile.extension) {
      throw new Error("The registered automation script type changed after it was selected.");
    }
    return { ...profile, scriptPath: validated.scriptPath };
  }

  private async read(workingCopyId: string): Promise<StoredAutomationProfiles> {
    const target = profileFilePath(this.directory, workingCopyId);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(target, "utf8")) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, workingCopyId, profiles: [] };
      }
      throw new Error("Automation profile configuration could not be read safely.");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Automation profile configuration is invalid.");
    }
    const record = parsed as Partial<StoredAutomationProfiles>;
    if (record.version !== 1 || record.workingCopyId !== workingCopyId || !Array.isArray(record.profiles)) {
      throw new Error("Automation profile configuration is invalid.");
    }
    const profiles = record.profiles.map(normalizeStoredProfile).filter((profile): profile is AutomationProfile => Boolean(profile));
    const defaultProfileId = typeof record.defaultProfileId === "string" && profiles.some((profile) => profile.id === record.defaultProfileId)
      ? record.defaultProfileId
      : undefined;
    return { version: 1, workingCopyId, ...(defaultProfileId ? { defaultProfileId } : {}), profiles };
  }

  private async write(state: StoredAutomationProfiles): Promise<void> {
    const target = profileFilePath(this.directory, state.workingCopyId);
    await mkdir(this.directory, { recursive: true });
    const temporary = path.join(this.directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      await rename(temporary, target);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  private async queueMutation<T>(workingCopyId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.pendingMutations.get(workingCopyId) ?? Promise.resolve();
    const mutation = previous.then(() => this.withProfileLock(workingCopyId, action));
    const settled = mutation.then(() => undefined, () => undefined);
    this.pendingMutations.set(workingCopyId, settled);
    void settled.then(() => {
      if (this.pendingMutations.get(workingCopyId) === settled) {
        this.pendingMutations.delete(workingCopyId);
      }
    });
    return mutation;
  }

  private async withProfileLock<T>(workingCopyId: string, action: () => Promise<T>): Promise<T> {
    const target = profileFilePath(this.directory, workingCopyId);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const canonicalDirectory = await canonicalizePath(this.directory);
    const canonicalTarget = path.join(canonicalDirectory, path.basename(target));
    return withLocalStateLock(canonicalTarget, {
      endpointName: "svn-tree-workbench-automation-profile",
      timeoutMs: PROFILE_LOCK_TIMEOUT_MS,
      busyError: () => new AutomationProfileStoreBusyError(),
    }, action);
  }
}
