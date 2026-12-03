import { describe, expect, it } from "vitest";
import { SessionCredentialStore } from "../../server/src/credentials.js";

describe("ephemeral SVN credentials", () => {
  it("returns only a non-secret lease summary and zeroes the password when cleared", () => {
    const store = new SessionCredentialStore();
    const summary = store.set("session", " test-user ", "temporary-secret");
    const lease = store.get("session");
    const acquired = store.acquire("session");

    expect(summary).toMatchObject({ configured: true, username: "test-user" });
    expect(JSON.stringify(summary)).not.toContain("temporary-secret");
    expect(lease?.password.toString("utf8")).toBe("temporary-secret");
    expect(acquired?.password.toString("utf8")).toBe("temporary-secret");

    store.release(acquired);
    expect(acquired?.password.every((value) => value === 0)).toBe(true);

    store.clear("session");

    expect(store.summary("session")).toEqual({ configured: false });
    expect(lease?.password.every((value) => value === 0)).toBe(true);
  });

  it("expires and zeroes a short-lived lease", async () => {
    const store = new SessionCredentialStore(25);
    store.set("session", "user", "secret");
    const lease = store.get("session");
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(lease?.password.every((value) => value === 0)).toBe(true);
    expect(store.get("session")).toBeUndefined();
  });

  it("rejects credentials that cannot be passed safely through password stdin", () => {
    const store = new SessionCredentialStore();
    expect(() => store.set("session", "", "secret")).toThrow(/username/i);
    expect(() => store.set("session", "user", "line-one\nline-two")).toThrow(/control/i);
    expect(() => store.set("session", "user", "")).toThrow(/password/i);
  });

  it("isolates Relocate target credentials and promotes only the approved target after relocation", () => {
    const store = new SessionCredentialStore();
    const primary = store.set("session", "source-user", "source-secret");
    const sourceLease = store.get("session");
    const targetRoot = "svn://target.example.test/repository";
    const otherRoot = "svn://other.example.test/repository";
    const target = store.set("session", "target-user", "target-secret", `${targetRoot}/`);
    const targetLease = store.get("session", targetRoot);

    expect(primary).not.toHaveProperty("repositoryRoot");
    expect(target).toMatchObject({ repositoryRoot: targetRoot, username: "target-user" });
    const acquiredSource = store.acquire("session");
    const acquiredTarget = store.acquire("session", targetRoot);
    expect(acquiredSource?.username).toBe("source-user");
    expect(acquiredTarget?.username).toBe("target-user");
    expect(store.acquire("session", otherRoot)).toBeUndefined();
    store.release(acquiredSource);
    store.release(acquiredTarget);

    const activated = store.activateRepositoryRoot("session", targetRoot);
    expect(activated).toMatchObject({ configured: true, username: "target-user" });
    expect(activated).not.toHaveProperty("repositoryRoot");
    const acquiredPromoted = store.acquire("session");
    expect(acquiredPromoted?.username).toBe("target-user");
    expect(store.acquire("session", targetRoot)).toBeUndefined();
    expect(sourceLease?.password.every((value) => value === 0)).toBe(true);
    expect(targetLease?.password.some((value) => value !== 0)).toBe(true);
    store.release(acquiredPromoted);

    store.clear("session");
    expect(targetLease?.password.every((value) => value === 0)).toBe(true);
  });

  it("uses canonical repository identity keys and zeroes a replaced equivalent lease", () => {
    const store = new SessionCredentialStore();
    store.set(
      "session",
      "first-user",
      "first-secret",
      "svn://EXAMPLE.test:3690/repository/",
    );
    const firstLease = store.get("session", "svn://example.test/repository");

    expect(firstLease).toMatchObject({
      username: "first-user",
      repositoryRoot: "svn://example.test/repository",
    });

    store.set(
      "session",
      "second-user",
      "second-secret",
      "svn://example.test/repository",
    );

    expect(firstLease?.password.every((value) => value === 0)).toBe(true);
    expect(store.get("session", "svn://EXAMPLE.test:3690/repository/")).toMatchObject({
      username: "second-user",
      repositoryRoot: "svn://example.test/repository",
    });
    expect(store.summary("session", "svn://example.test:3690/repository/")).toMatchObject({
      configured: true,
      username: "second-user",
      repositoryRoot: "svn://example.test/repository",
    });

    store.clearAll();
  });

  it("activates a target lease through an equivalent canonical repository spelling", () => {
    const store = new SessionCredentialStore();
    store.set("session", "source-user", "source-secret");
    store.set(
      "session",
      "target-user",
      "target-secret",
      "svn://EXAMPLE.test:3690/repository/",
    );

    const activated = store.activateRepositoryRoot(
      "session",
      "svn://example.test/repository",
    );

    expect(activated).toMatchObject({ configured: true, username: "target-user" });
    const promoted = store.acquire("session");
    expect(promoted?.username).toBe("target-user");
    expect(store.acquire("session", "svn://example.test/repository")).toBeUndefined();
    store.release(promoted);
    store.clearAll();
  });
});
