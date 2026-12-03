import brand from "../../../brand/sealsvn/brand.json" with { type: "json" };
import enUS from "../../../locales/en-US.json" with { type: "json" };
import zhCN from "../../../locales/zh-CN.json" with { type: "json" };
import type { MessageKey } from "./types.ts";

export type Locale = "zh-CN" | "en-US";
export const DEFAULT_LOCALE: Locale = "zh-CN";
export const PRODUCT_DISPLAY_NAME = brand.displayName;
export const PRODUCT_BRAND_COLOR = brand.brandColor;

export type MessageParams = Readonly<Record<string, string | number>>;
export interface Catalog {
  readonly [key: string]: string | Catalog;
}
export type Catalogs = Readonly<Partial<Record<Locale, Catalog>>>;

const catalogs: Readonly<Record<Locale, Catalog>> = { "en-US": enUS, "zh-CN": zhCN };

export function isLocale(value: unknown): value is Locale {
  return value === "zh-CN" || value === "en-US";
}

function catalogValue(catalog: Catalog, key: string): string | undefined {
  let value: string | Catalog | undefined = catalog;
  for (const segment of key.split(".")) {
    if (!value || typeof value === "string") return undefined;
    value = value[segment];
  }
  return typeof value === "string" ? value : undefined;
}

function interpolate(template: string, params: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{\{([A-Za-z][A-Za-z0-9]*)\}\}/gu, (_match, name: string) => String(params[name] ?? `{{${name}}}`));
}

export function translateFromCatalogs(
  sourceCatalogs: Catalogs,
  locale: Locale,
  key: MessageKey,
  params: MessageParams = {},
): string {
  const localized = sourceCatalogs[locale] ? catalogValue(sourceCatalogs[locale], key) : undefined;
  const fallback = sourceCatalogs["en-US"] ? catalogValue(sourceCatalogs["en-US"], key) : undefined;
  const isDevelopment = globalThis.location?.hostname === "localhost"
    || globalThis.location?.hostname === "127.0.0.1";
  if (!localized && isDevelopment) console.warn(`[SealSVN i18n] Missing ${locale} message: ${key}`);
  if (!localized && !fallback) throw new Error(`SealSVN i18n key is missing from the English catalog: ${key}`);
  return interpolate(localized ?? fallback!, params);
}

export function translate(locale: Locale, key: MessageKey, params: MessageParams = {}): string {
  return translateFromCatalogs(catalogs, locale, key, params);
}

export function createTranslator(locale: Locale) {
  return (key: MessageKey, params: MessageParams = {}) => translate(locale, key, params);
}

const documentTranslators: Readonly<Record<Locale, ReturnType<typeof createTranslator>>> = {
  "zh-CN": createTranslator("zh-CN"),
  "en-US": createTranslator("en-US"),
};

export function documentLocale(): Locale {
  const candidate = globalThis.document?.documentElement.lang;
  return isLocale(candidate) ? candidate : DEFAULT_LOCALE;
}

export function setDocumentLocale(locale: Locale): void {
  if (globalThis.document) globalThis.document.documentElement.lang = locale;
}

export function documentTranslator() {
  return documentTranslators[documentLocale()];
}
