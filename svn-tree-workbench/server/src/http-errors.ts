import { SvnCommandError } from "./svn-runner.js";

export type HttpErrorCode =
  | "SESSION_AUTH_INVALID"
  | "SVN_AUTH_REQUIRED"
  | "HOST_FORBIDDEN"
  | "ORIGIN_FORBIDDEN"
  | "READ_ONLY_POLICY"
  | "WORKBENCH_NOT_AUTHORIZED"
  | "WORKING_COPY_NOT_FOUND"
  | "JOB_NOT_FOUND"
  | "AUTOMATION_PROFILE_NOT_FOUND"
  | "JOB_CONFLICT"
  | "SESSION_CAPACITY"
  | "SESSION_BUSY"
  | "WORKING_COPY_REGISTRY_BUSY"
  | "WORKING_COPY_PICKER_BUSY"
  | "SCRIPT_PICKER_BUSY"
  | "AUTOMATION_PROFILE_STORE_BUSY"
  | "WRITE_APPROVAL_DENIED"
  | "JOB_UNAVAILABLE"
  | "WRITE_APPROVAL_UNAVAILABLE"
  | "WORKING_COPY_PICKER_UNAVAILABLE"
  | "SCRIPT_PICKER_UNAVAILABLE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "REQUEST_TOO_LARGE"
  | "PREVIEW_CONFLICT"
  | "CONFLICT_RESOLVED"
  | "SVN_LOCK_ALREADY_HELD"
  | "OPERATION_PLAN_BLOCKED"
  | "UNSAFE_CONTENT"
  | "INVALID_REQUEST"
  | "INTERNAL_ERROR";

export const HTTP_STATUS_BY_ERROR_CODE: Readonly<Record<HttpErrorCode, number>> = {
  SESSION_AUTH_INVALID: 401,
  SVN_AUTH_REQUIRED: 401,
  HOST_FORBIDDEN: 403,
  ORIGIN_FORBIDDEN: 403,
  READ_ONLY_POLICY: 403,
  WORKBENCH_NOT_AUTHORIZED: 403,
  WORKING_COPY_NOT_FOUND: 404,
  JOB_NOT_FOUND: 404,
  AUTOMATION_PROFILE_NOT_FOUND: 404,
  JOB_CONFLICT: 409,
  SESSION_CAPACITY: 409,
  SESSION_BUSY: 409,
  WORKING_COPY_REGISTRY_BUSY: 409,
  WORKING_COPY_PICKER_BUSY: 409,
  SCRIPT_PICKER_BUSY: 409,
  AUTOMATION_PROFILE_STORE_BUSY: 409,
  WRITE_APPROVAL_DENIED: 403,
  JOB_UNAVAILABLE: 503,
  WRITE_APPROVAL_UNAVAILABLE: 503,
  WORKING_COPY_PICKER_UNAVAILABLE: 503,
  SCRIPT_PICKER_UNAVAILABLE: 503,
  UNSUPPORTED_MEDIA_TYPE: 415,
  REQUEST_TOO_LARGE: 413,
  PREVIEW_CONFLICT: 409,
  CONFLICT_RESOLVED: 409,
  SVN_LOCK_ALREADY_HELD: 409,
  OPERATION_PLAN_BLOCKED: 422,
  UNSAFE_CONTENT: 422,
  INVALID_REQUEST: 400,
  INTERNAL_ERROR: 500,
};

export type HttpErrorArgs = Readonly<Record<string, string | number>>;

export class WorkbenchHttpError extends Error {
  constructor(
    readonly code: HttpErrorCode,
    readonly fallback: string,
    readonly args: HttpErrorArgs = {},
  ) {
    super(fallback);
    this.name = "WorkbenchHttpError";
  }
}

export interface HttpErrorPresentation {
  code: HttpErrorCode;
  httpStatus: number;
  args: HttpErrorArgs;
  fallback: string;
  source: "typed" | "svn-code" | "legacy-fallback";
}

function fallbackOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function presentation(
  code: HttpErrorCode,
  fallback: string,
  args: HttpErrorArgs,
  source: HttpErrorPresentation["source"],
): HttpErrorPresentation {
  return { code, httpStatus: HTTP_STATUS_BY_ERROR_CODE[code], args, fallback, source };
}

function svnAuthenticationCode(error: unknown): HttpErrorCode | undefined {
  if (!(error instanceof SvnCommandError)) return undefined;
  const diagnostic = `${error.message}\n${error.stderr}`;
  if (/\bE(?:170001|215004)\b/u.test(diagnostic)) return "SVN_AUTH_REQUIRED";
  return undefined;
}

function legacyFallbackCode(fallback: string): HttpErrorCode {
  // These patterns preserve responses from pre-L-3 raw Error call sites. New
  // application errors must use WorkbenchHttpError or a mapped class code.
  if (/auth(?:entication|orization)|\bcredentials?\s+(?:are\s+)?required\b|\brequires?\s+(?:SVN\s+)?credentials?\b/i.test(fallback)) return "SVN_AUTH_REQUIRED";
  if (/Host header/i.test(fallback)) return "HOST_FORBIDDEN";
  if (/Origin/i.test(fallback)) return "ORIGIN_FORBIDDEN";
  if (/protected as read-only|protected read-only/i.test(fallback)) return "READ_ONLY_POLICY";
  if (/not authorized for the current workbench window/i.test(fallback)) return "WORKBENCH_NOT_AUTHORIZED";
  if (/Registered working copy was not found/i.test(fallback)) return "WORKING_COPY_NOT_FOUND";
  if (/Content-Type/i.test(fallback)) return "UNSUPPORTED_MEDIA_TYPE";
  if (/body is too large|exceeds (?:the )?\d+(?:-byte| bytes).*limit|exceeded the safety limit|exact conflict change review exceeds \d+ bytes|more than \d+ conflict artifacts/i.test(fallback)) return "REQUEST_TOO_LARGE";
  if (/changed|expired|no longer|already been used|already running|already locked|does not own a lock|conflict metadata/i.test(fallback)) return "PREVIEW_CONFLICT";
  if (/cannot be edited safely|does not have an editable text aspect|did not provide the .* conflict artifact|conflict artifacts? cannot be edited|not safely editable|working file encoding is unavailable|contains binary control characters|unsupported .* conflict files?|conflict files? (?:are )?not supported|incomplete code unit|aggregate text safety limit|appears to contain binary data|neither valid UTF-8 nor lossless native text/i.test(fallback)) return "UNSAFE_CONTENT";
  if (/acknowledg|conflict result must be text|outside|unsafe|invalid|required|select|only unversioned|must be|losslessly|JSON body|Unexpected token/i.test(fallback)) return "INVALID_REQUEST";
  return "INTERNAL_ERROR";
}

export function presentHttpError(error: unknown, applicationCode?: HttpErrorCode): HttpErrorPresentation {
  if (error instanceof WorkbenchHttpError) {
    return presentation(error.code, error.fallback, error.args, "typed");
  }
  const fallback = fallbackOf(error);
  if (applicationCode) return presentation(applicationCode, fallback, {}, "typed");
  const svnCode = svnAuthenticationCode(error);
  if (svnCode) return presentation(svnCode, fallback, {}, "svn-code");
  return presentation(legacyFallbackCode(fallback), fallback, {}, "legacy-fallback");
}
