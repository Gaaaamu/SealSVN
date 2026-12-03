import path from "node:path";

const SUPPORTED_PROTOCOLS = new Set([
  "file:",
  "http:",
  "https:",
  "svn:",
  "svn+ssh:",
] as const);

const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  "http:": "80",
  "https:": "443",
  "svn:": "3690",
  "svn+ssh:": "22",
};

const UNSAFE_WRITE_URL_ESCAPE = /%(?:00|25|2e|2f|5c)/iu;

interface NormalizedRepositoryUrl {
  url: string;
  protocol: string;
  username: string;
  hostname: string;
  effectivePort: string;
  decodedPathname: string;
}

function rawAuthorityHasPassword(input: string): boolean {
  const schemeEnd = input.indexOf(":");
  if (schemeEnd < 0) return false;
  const afterScheme = input.slice(schemeEnd + 1);
  if (!afterScheme.startsWith("//")) return false;
  const remainder = afterScheme.slice(2);
  const authorityEnd = remainder.search(/[/?#]/u);
  const authority = authorityEnd < 0 ? remainder : remainder.slice(0, authorityEnd);
  const usernameEnd = authority.lastIndexOf("@");
  return usernameEnd >= 0 && authority.slice(0, usernameEnd).includes(":");
}

function encodeRepositoryPathname(decodedPathname: string): string {
  return decodedPathname
    .split("/")
    .map((segment) => encodeURIComponent(segment).replace(/%3A/giu, ":"))
    .join("/");
}

function normalizeDecodedPathname(parsed: URL, label: string): string {
  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(parsed.pathname || "/");
  } catch {
    throw new TypeError(`${label} contains malformed percent encoding.`);
  }
  if (decodedPathname.includes("\\") || decodedPathname.includes("\0")) {
    throw new TypeError(`${label} contains an unsafe repository path.`);
  }

  let normalizedPathname = path.posix.normalize(decodedPathname || "/");
  if (!normalizedPathname.startsWith("/")) normalizedPathname = `/${normalizedPathname}`;
  if (normalizedPathname !== "/") normalizedPathname = normalizedPathname.replace(/\/+$/u, "");
  return normalizedPathname || "/";
}

function parseRepositoryUrl(input: string, label: string): NormalizedRepositoryUrl {
  if (typeof input !== "string" || input.length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  if (/[\0\r\n]/u.test(input)) {
    throw new TypeError(`${label} contains forbidden control characters.`);
  }
  if (input.includes("\\")) {
    throw new TypeError(`${label} contains an unsafe repository path.`);
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new TypeError(`${label} must be a non-empty string.`);
  }
  if (trimmed.includes("?")) {
    throw new TypeError(`${label} must not include a query.`);
  }
  if (trimmed.includes("#")) {
    throw new TypeError(`${label} must not include a fragment.`);
  }
  if (rawAuthorityHasPassword(trimmed)) {
    throw new TypeError(`${label} must not include a password.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError(`${label} is invalid; expected an absolute URL.`);
  }

  const protocol = parsed.protocol.toLowerCase();
  if (!SUPPORTED_PROTOCOLS.has(protocol as never)) {
    throw new TypeError(`${label} uses an unsupported protocol.`);
  }
  const schemeRemainder = trimmed.slice(protocol.length);
  if (
    protocol !== "file:"
      ? !schemeRemainder.startsWith("//")
      : !schemeRemainder.startsWith("//")
        && !schemeRemainder.startsWith("/")
        && !/^[A-Za-z]:\//u.test(schemeRemainder)
  ) {
    throw new TypeError(`${label} is invalid; expected an absolute URL.`);
  }
  if (parsed.password.length > 0) {
    throw new TypeError(`${label} must not include a password.`);
  }
  if (protocol !== "file:" && parsed.hostname.length === 0) {
    throw new TypeError(`${label} must include a hostname.`);
  }

  let username: string;
  try {
    username = decodeURIComponent(parsed.username);
  } catch {
    throw new TypeError(`${label} contains malformed percent encoding.`);
  }
  if (/[\0\r\n]/u.test(username)) {
    throw new TypeError(`${label} contains forbidden control characters.`);
  }

  const decodedPathname = normalizeDecodedPathname(parsed, label);
  const hostname = parsed.hostname.toLowerCase();
  const defaultPort = DEFAULT_PORTS[protocol] ?? "";
  const effectivePort = parsed.port || defaultPort;

  parsed.hostname = hostname;
  parsed.username = encodeURIComponent(username);
  if (defaultPort && parsed.port === defaultPort) parsed.port = "";
  parsed.pathname = encodeRepositoryPathname(decodedPathname);

  return {
    url: parsed.href,
    protocol,
    username,
    hostname,
    effectivePort,
    decodedPathname,
  };
}

function repositoryUrlIsWithinNormalizedRoot(
  root: NormalizedRepositoryUrl,
  candidate: NormalizedRepositoryUrl,
): boolean {
  if (
    root.protocol !== candidate.protocol
    || root.username !== candidate.username
    || root.hostname !== candidate.hostname
    || root.effectivePort !== candidate.effectivePort
  ) {
    return false;
  }
  if (root.decodedPathname === "/") return true;
  return candidate.decodedPathname === root.decodedPathname
    || candidate.decodedPathname.startsWith(`${root.decodedPathname}/`);
}

export function normalizeRepositoryRootUrl(
  input: string,
  label = "Repository URL",
): string {
  return parseRepositoryUrl(input, label).url;
}

export function normalizeWriteRepositoryUrl(
  input: string,
  label = "Repository URL",
): string {
  if (typeof input === "string" && UNSAFE_WRITE_URL_ESCAPE.test(input)) {
    throw new TypeError(`${label} contains an unsafe percent-encoded path.`);
  }
  return normalizeRepositoryRootUrl(input, label);
}

export function normalizeContainedWriteRepositoryUrl(
  repositoryRootInput: string,
  candidateInput: string,
  label = "Repository URL",
): string {
  const root = parseRepositoryUrl(
    normalizeWriteRepositoryUrl(repositoryRootInput, "Repository root URL"),
    "Repository root URL",
  );
  const candidate = parseRepositoryUrl(
    normalizeWriteRepositoryUrl(candidateInput, label),
    label,
  );
  if (!repositoryUrlIsWithinNormalizedRoot(root, candidate)) {
    throw new TypeError(`${label} is outside the repository root.`);
  }
  return candidate.url;
}

export function repositoryUrlsEqual(leftInput: string, rightInput: string): boolean {
  try {
    return repositoryUrlIdentityKey(leftInput) === repositoryUrlIdentityKey(rightInput);
  } catch {
    return false;
  }
}

export function repositoryUrlIsWithinRoot(
  repositoryRootInput: string,
  candidateInput: string,
): boolean {
  try {
    return repositoryUrlIsWithinNormalizedRoot(
      parseRepositoryUrl(repositoryRootInput, "Repository root URL"),
      parseRepositoryUrl(candidateInput, "Repository URL"),
    );
  } catch {
    return false;
  }
}

export function repositoryUrlIdentityKey(input: string): string {
  const normalized = parseRepositoryUrl(input, "Repository URL");
  return JSON.stringify([
    normalized.protocol,
    normalized.username,
    normalized.hostname,
    normalized.effectivePort,
    normalized.decodedPathname,
  ]);
}

export function repositoryTransportKey(input: string): string {
  const normalized = parseRepositoryUrl(input, "Repository URL");
  return JSON.stringify([
    normalized.protocol,
    normalized.username,
    normalized.hostname,
    normalized.effectivePort,
  ]);
}
