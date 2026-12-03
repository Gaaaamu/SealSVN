import { afterEach, describe, expect, it, vi } from "vitest";

interface ApiClientShape {
  jobs(): Promise<unknown>;
  session(): Promise<unknown>;
}

interface ApiErrorShape extends Error {
  readonly status: number;
  readonly code?: string;
  readonly args: Readonly<Record<string, string | number>>;
  readonly fallback: string;
}

type ApiErrorConstructor = new (
  message: string,
  status: number,
  code?: string,
  args?: Readonly<Record<string, string | number>>,
  fallback?: string,
) => ApiErrorShape;

async function loadApiModule(): Promise<{
  ApiClient: new (token: string) => ApiClientShape;
  ApiError: ApiErrorConstructor;
  isAuthRequired: (error: unknown) => boolean;
}> {
  // Keep the UI module out of the root NodeNext typecheck graph; Vitest loads the
  // real TypeScript module through its Vite transform using the UI's resolution.
  const apiModulePath: string = "../../ui/src/api.js";
  return await import(apiModulePath) as {
    ApiClient: new (token: string) => ApiClientShape;
    ApiError: ApiErrorConstructor;
    isAuthRequired: (error: unknown) => boolean;
  };
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("Expected the API request to reject.");
    },
    (error: unknown) => error,
  );
}

function expectApiError(
  error: unknown,
  ApiError: ApiErrorConstructor,
  status: number,
  message: string,
): ApiErrorShape {
  expect(error).toBeInstanceOf(ApiError);
  const apiError = error as ApiErrorShape;
  expect(apiError).toMatchObject({
    name: "ApiError",
    message,
    status,
  });
  return apiError;
}

describe("ApiClient response error normalization", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("preserves a valid JSON error message, status, and code", async () => {
    const { ApiClient, ApiError } = await loadApiModule();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ error: "Repository credentials are required.", code: "SVN_AUTH_REQUIRED" }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    )));

    const error = expectApiError(
      await rejectionOf(new ApiClient("session-token").session()),
      ApiError,
      401,
      "Repository credentials are required.",
    );
    expect(error.code).toBe("SVN_AUTH_REQUIRED");
  });

  it("preserves structured error arguments and fallback without treating them as UI logic", async () => {
    const { ApiClient, ApiError } = await loadApiModule();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({
        error: "Working copy unavailable.",
        code: "WORKING_COPY_NOT_FOUND",
        args: { workingCopyId: "wc-1", retryAfter: 3, ignored: true },
        fallback: "Registered working copy was not found.",
      }),
      { status: 404, headers: { "Content-Type": "application/json" } },
    )));

    const error = expectApiError(
      await rejectionOf(new ApiClient("session-token").session()),
      ApiError,
      404,
      "Working copy unavailable.",
    );
    expect(error).toMatchObject({
      code: "WORKING_COPY_NOT_FOUND",
      args: { workingCopyId: "wc-1", retryAfter: 3 },
      fallback: "Registered working copy was not found.",
    });
  });

  it("recognizes only the exact repository authentication error contract", async () => {
    const { ApiError, isAuthRequired } = await loadApiModule();

    expect(isAuthRequired(new ApiError("Credentials required.", 401, "SVN_AUTH_REQUIRED"))).toBe(true);
    expect(isAuthRequired(new ApiError("Wrong status.", 403, "SVN_AUTH_REQUIRED"))).toBe(false);
    expect(isAuthRequired(new ApiError("Wrong code.", 401, "OTHER_ERROR"))).toBe(false);
    expect(isAuthRequired({ status: 401, code: "SVN_AUTH_REQUIRED" })).toBe(false);
  });

  it("normalizes non-JSON success and failure bodies without exposing their contents", async () => {
    const { ApiClient, ApiError } = await loadApiModule();
    for (const status of [200, 503]) {
      const privateBody = `private upstream body for ${status}`;
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(privateBody, { status })));

      const error = expectApiError(
        await rejectionOf(new ApiClient("session-token").session()),
        ApiError,
        status,
        status === 200 ? "Invalid response (200)." : "Request failed (503).",
      );
      expect(error.code).toBeUndefined();
      expect(error.message).not.toContain(privateBody);
    }
  });

  it("normalizes JSON null and scalar success and failure bodies", async () => {
    const { ApiClient, ApiError } = await loadApiModule();
    for (const status of [200, 400]) {
      for (const body of [null, "private scalar", 42, false]) {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(body), {
          status,
          headers: { "Content-Type": "application/json" },
        })));

        const error = expectApiError(
          await rejectionOf(new ApiClient("session-token").session()),
          ApiError,
          status,
          status === 200 ? "Invalid response (200)." : "Request failed (400).",
        );
        expect(error.code).toBeUndefined();
      }
    }
  });

  it("preserves successful arrays and normalizes error arrays without exposing their contents", async () => {
    const { ApiClient, ApiError } = await loadApiModule();
    const privateArray = [{ id: "private-job-id" }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(privateArray), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })));

    await expect(new ApiClient("session-token").jobs()).resolves.toEqual(privateArray);

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(privateArray), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    })));
    const error = expectApiError(
      await rejectionOf(new ApiClient("session-token").jobs()),
      ApiError,
      400,
      "Request failed (400).",
    );
    expect(error.code).toBeUndefined();
    expect(error.message).not.toContain("private-job-id");
  });

  it("rethrows a body-read AbortError by identity", async () => {
    const { ApiClient } = await loadApiModule();
    const abortError = new DOMException("The operation was aborted.", "AbortError");
    const response = {
      ok: false,
      status: 503,
      json: vi.fn().mockRejectedValue(abortError),
    } as unknown as Response;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    expect(await rejectionOf(new ApiClient("session-token").session())).toBe(abortError);
  });
});
