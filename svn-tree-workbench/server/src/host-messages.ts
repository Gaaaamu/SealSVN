import enUS from "../../locales/en-US.json" with { type: "json" };
import zhCN from "../../locales/zh-CN.json" with { type: "json" };
import { DEFAULT_LOCALE, isLocale, type Locale } from "./locale.js";

export const HOST_MESSAGE_KEYS = [
  "native.unsaved.message",
  "native.unsaved.stay",
  "native.unsaved.leave",
  "native.workingCopyPicker.title",
  "native.workingCopyPicker.filter",
  "native.scriptPicker.title",
  "native.scriptPicker.filter",
  "native.service.startupTimeout",
  "native.service.startupFailed",
  "native.service.stoppedBeforeStartup",
  "native.service.stoppedUnexpectedly",
  "native.service.startupOutputUnavailable",
  "native.service.desktopStartupFailed",
] as const;

export type HostMessageKey = typeof HOST_MESSAGE_KEYS[number];
export type HostMessageArgs = Readonly<Record<string, string | number>>;

const hostMessageValues: Record<Locale, Record<HostMessageKey, string>> = {
  "en-US": {
    "native.unsaved.message": enUS.native.unsaved.message,
    "native.unsaved.stay": enUS.native.unsaved.stay,
    "native.unsaved.leave": enUS.native.unsaved.leave,
    "native.workingCopyPicker.title": enUS.native.workingCopyPicker.title,
    "native.workingCopyPicker.filter": enUS.native.workingCopyPicker.filter,
    "native.scriptPicker.title": enUS.native.scriptPicker.title,
    "native.scriptPicker.filter": enUS.native.scriptPicker.filter,
    "native.service.startupTimeout": enUS.native.service.startupTimeout,
    "native.service.startupFailed": enUS.native.service.startupFailed,
    "native.service.stoppedBeforeStartup": enUS.native.service.stoppedBeforeStartup,
    "native.service.stoppedUnexpectedly": enUS.native.service.stoppedUnexpectedly,
    "native.service.startupOutputUnavailable": enUS.native.service.startupOutputUnavailable,
    "native.service.desktopStartupFailed": enUS.native.service.desktopStartupFailed,
  },
  "zh-CN": {
    "native.unsaved.message": zhCN.native.unsaved.message,
    "native.unsaved.stay": zhCN.native.unsaved.stay,
    "native.unsaved.leave": zhCN.native.unsaved.leave,
    "native.workingCopyPicker.title": zhCN.native.workingCopyPicker.title,
    "native.workingCopyPicker.filter": zhCN.native.workingCopyPicker.filter,
    "native.scriptPicker.title": zhCN.native.scriptPicker.title,
    "native.scriptPicker.filter": zhCN.native.scriptPicker.filter,
    "native.service.startupTimeout": zhCN.native.service.startupTimeout,
    "native.service.startupFailed": zhCN.native.service.startupFailed,
    "native.service.stoppedBeforeStartup": zhCN.native.service.stoppedBeforeStartup,
    "native.service.stoppedUnexpectedly": zhCN.native.service.stoppedUnexpectedly,
    "native.service.startupOutputUnavailable": zhCN.native.service.startupOutputUnavailable,
    "native.service.desktopStartupFailed": zhCN.native.service.desktopStartupFailed,
  },
};

export function normalizeHostLocale(value: unknown): Locale {
  return isLocale(value) ? value : DEFAULT_LOCALE;
}

export function hostMessage(
  locale: unknown,
  key: HostMessageKey,
  args: HostMessageArgs = {},
): string {
  const template = hostMessageValues[normalizeHostLocale(locale)][key];
  return template.replace(/\{\{([A-Za-z][A-Za-z0-9]*)\}\}/gu, (_match, name: string) => String(args[name] ?? `{{${name}}}`));
}
