import path from "node:path";

const DEFAULT_WINDOWS_ROOT = "C:\\Windows";

export function windowsSystemRoot(
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const configuredRoot = environment.SystemRoot?.trim();
  return configuredRoot && /^[A-Za-z]:[\\/]/u.test(configuredRoot)
    ? path.win32.normalize(configuredRoot)
    : DEFAULT_WINDOWS_ROOT;
}

export function windowsSystem32Executable(
  executableName: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.exe$/iu.test(executableName)) {
    throw new Error("Windows system executable name is invalid.");
  }
  return path.win32.join(windowsSystemRoot(environment), "System32", executableName);
}

export function windowsPowerShellExecutable(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return path.win32.join(
    windowsSystemRoot(environment),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}
