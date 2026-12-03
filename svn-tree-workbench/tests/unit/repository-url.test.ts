import { describe, expect, it } from "vitest";
import {
  normalizeContainedWriteRepositoryUrl,
  normalizeRepositoryRootUrl,
  normalizeWriteRepositoryUrl,
  repositoryTransportKey,
  repositoryUrlIdentityKey,
  repositoryUrlIsWithinRoot,
  repositoryUrlsEqual,
} from "../../server/src/repository-url.js";

describe("repository URL normalization", () => {
  it("canonicalizes hosts, default ports, paths, and surrounding whitespace", () => {
    expect(normalizeRepositoryRootUrl("  svn://EXAMPLE.test:3690/repo/  "))
      .toBe("svn://example.test/repo");
    expect(normalizeRepositoryRootUrl("svn+ssh://Alice@EXAMPLE.test:22/repo/"))
      .toBe("svn+ssh://Alice@example.test/repo");
    expect(normalizeRepositoryRootUrl("http://EXAMPLE.test:80/repo//child/"))
      .toBe("http://example.test/repo/child");
    expect(normalizeRepositoryRootUrl("https://EXAMPLE.test:443"))
      .toBe("https://example.test/");
    expect(normalizeRepositoryRootUrl("file:///C:/repo/"))
      .toBe("file:///C:/repo");
  });

  it("treats canonical spellings as identical while preserving username identity", () => {
    expect(repositoryUrlsEqual(
      "svn://EXAMPLE.test/repo/",
      "svn://example.test:3690/repo",
    )).toBe(true);
    expect(repositoryUrlsEqual(
      "svn+ssh://Alice@example.test/repo",
      "svn+ssh://alice@example.test:22/repo/",
    )).toBe(false);
    expect(repositoryUrlIdentityKey("svn://EXAMPLE.test:3690/repo/"))
      .toBe(JSON.stringify(["svn:", "", "example.test", "3690", "/repo"]));
    expect(repositoryTransportKey("svn+ssh://Alice@EXAMPLE.test:22/repo/trunk"))
      .toBe(JSON.stringify(["svn+ssh:", "Alice", "example.test", "22"]));
    expect(repositoryUrlsEqual(
      "svn+ssh://Al%69ce@example.test/repo",
      "svn+ssh://Alice@example.test:22/repo/",
    )).toBe(true);
    const percentUsername = normalizeRepositoryRootUrl(
      "svn+ssh://A%25B@example.test:22/repo/",
    );
    expect(percentUsername).toBe("svn+ssh://A%25B@example.test/repo");
    expect(normalizeRepositoryRootUrl(percentUsername)).toBe(percentUsername);
  });

  it("normalizes decoded paths and preserves safe encoded path data", () => {
    expect(normalizeRepositoryRootUrl("https://example.test/repo/a%20b/"))
      .toBe("https://example.test/repo/a%20b");
    expect(normalizeRepositoryRootUrl("https://example.test/repo/literal%25/"))
      .toBe("https://example.test/repo/literal%25");
    expect(normalizeRepositoryRootUrl("https://example.test/repo/目录/"))
      .toBe("https://example.test/repo/%E7%9B%AE%E5%BD%95");
    expect(repositoryUrlsEqual(
      "https://example.test/repo/%E7%9B%AE%E5%BD%95",
      "https://example.test/repo/目录/",
    )).toBe(true);
  });

  it("accepts only supported absolute repository URL forms", () => {
    for (const valid of [
      "file:///tmp/repo",
      "file:/tmp/repo",
      "file:C:/repo",
      "http://example.test/repo",
      "https://example.test/repo",
      "svn://example.test/repo",
      "svn+ssh://user@example.test/repo",
    ]) {
      expect(() => normalizeRepositoryRootUrl(valid), valid).not.toThrow();
    }

    for (const invalid of [
      "",
      " \t ",
      "repo/trunk",
      "http:example.test/repo",
      "file:relative",
      "file:C:relative",
      "ftp://example.test/repo",
      "svn:///repo",
      "svn+ssh:///repo",
      "https://user:secret@example.test/repo",
      "https://example.test/repo?revision=1",
      "https://example.test/repo#fragment",
      "https://example.test/repo%",
      "https://example.test/repo\\child",
      "https://example.test/repo%5Cchild",
      "https://example.test/repo%00child",
      "https://example.test/repo\nchild",
      "https://example.test/repo\rchild",
      "https://example.test/repo\0child",
    ]) {
      expect(() => normalizeRepositoryRootUrl(invalid), JSON.stringify(invalid)).toThrow();
    }
  });
});

describe("repository URL containment", () => {
  it("uses transport identity and repository path segment boundaries", () => {
    expect(repositoryUrlIsWithinRoot(
      "svn://EXAMPLE.test:3690/repo/",
      "svn://example.test/repo/trunk",
    )).toBe(true);
    expect(repositoryUrlIsWithinRoot(
      "svn://example.test/repo",
      "svn://example.test/repo",
    )).toBe(true);
    expect(repositoryUrlIsWithinRoot(
      "svn://example.test/",
      "svn://example.test/other",
    )).toBe(true);
    expect(repositoryUrlIsWithinRoot(
      "svn://example.test/repo",
      "svn://example.test/repository/trunk",
    )).toBe(false);
    expect(repositoryUrlIsWithinRoot(
      "svn+ssh://alice@example.test/repo",
      "svn+ssh://bob@example.test/repo/trunk",
    )).toBe(false);
    expect(repositoryUrlIsWithinRoot(
      "https://example.test/repo",
      "http://example.test/repo/trunk",
    )).toBe(false);
    expect(repositoryUrlIsWithinRoot(
      "https://example.test/repo",
      "https://other.test/repo/trunk",
    )).toBe(false);
  });
});

describe("repository write URL policy", () => {
  it("accepts ordinary escaped path data and canonicalizes contained writes", () => {
    expect(normalizeWriteRepositoryUrl("https://EXAMPLE.test:443/repo/a%20b/"))
      .toBe("https://example.test/repo/a%20b");
    expect(normalizeContainedWriteRepositoryUrl(
      "https://example.test/repo/",
      "https://EXAMPLE.test:443/repo/branches/new%20branch/",
    )).toBe("https://example.test/repo/branches/new%20branch");
  });

  it("rejects unsafe direct and double-encoded path escapes before URL parsing", () => {
    for (const escape of [
      "%00",
      "%25",
      "%2e",
      "%2E",
      "%2f",
      "%2F",
      "%5c",
      "%5C",
      "%252f",
      "%25252f",
    ]) {
      expect(
        () => normalizeWriteRepositoryUrl(`https://example.test/repo/${escape}outside`),
        escape,
      ).toThrow(/unsafe percent-encoded path/i);
    }
  });

  it("rejects a write target outside the canonical repository root", () => {
    expect(() => normalizeContainedWriteRepositoryUrl(
      "svn://EXAMPLE.test:3690/repo",
      "svn://example.test/repository/branch",
    )).toThrow(/outside the repository root/i);
    expect(() => normalizeContainedWriteRepositoryUrl(
      "svn+ssh://alice@example.test/repo",
      "svn+ssh://bob@example.test/repo/branch",
    )).toThrow(/outside the repository root/i);
  });
});
