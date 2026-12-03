import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SvnCredentials } from "../../server/src/credentials.js";
import {
  RepositoryBrowser,
  buildRepositoryUrl,
  joinRepositoryPath,
  normalizeRepositoryPath,
  normalizeRepositoryRootUrl,
  parseRepositoryBrowserInfoXml,
  parseRepositoryListXml,
  parseRepositoryMimeTypeXml,
  parseRepositoryRevision,
  repositoryRootsEqual,
  repositoryUrlIsWithinRoot,
  type RepositorySvnRunner,
} from "../../server/src/repository-browser.js";
import type { RunSvnOptions, SvnRunResult } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import type { SvnRunner } from "../../server/src/svn-runner.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function infoXml(input: {
  kind?: "file" | "dir";
  url: string;
  root?: string;
  uuid?: string;
  revision?: number;
  size?: number;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<info>
  <entry kind="${input.kind ?? "dir"}" path="target" revision="${input.revision ?? 9}">
    <url>${input.url}</url>
    <repository><root>${input.root ?? "https://svn.example.test/repo"}</root><uuid>${input.uuid ?? "uuid-1"}</uuid></repository>
    ${input.size === undefined ? "" : `<size>${input.size}</size>`}
  </entry>
</info>`;
}

function listXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<lists><list path="https://svn.example.test/repo/trunk">
  <entry kind="file">
    <name>hello @ world.txt</name><size>12</size>
    <commit revision="8"><author>alice</author><date>2026-07-22T00:00:00.000000Z</date></commit>
    <lock><token>token-1</token><owner>alice</owner><comment>editing</comment><created>2026-07-22T00:00:00.000000Z</created></lock>
  </entry>
  <entry kind="dir"><name>目录</name><commit revision="7"><author>bob</author><date>2026-07-21T00:00:00.000000Z</date></commit></entry>
</list></lists>`;
}

class FakeRunner implements RepositorySvnRunner {
  readonly executable = "svn";
  readonly calls: Array<{ args: string[]; options?: RunSvnOptions }> = [];
  readonly responses: SvnRunResult[] = [];

  run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult> {
    this.calls.push({ args: [...args], ...(options ? { options } : {}) });
    const response = this.responses.shift();
    if (!response) return Promise.reject(new Error("Unexpected SVN call."));
    return Promise.resolve(response);
  }
}

function response(stdout: string, stdoutBuffer?: Buffer): SvnRunResult {
  return { stdout, ...(stdoutBuffer ? { stdoutBuffer } : {}), stderr: "", exitCode: 0 };
}

describe("repository browser path and revision validation", () => {
  it("normalizes strict repository-root-relative paths and encodes every segment", () => {
    expect(normalizeRepositoryPath("/")).toBe("/");
    expect(normalizeRepositoryPath("/trunk/目录/")).toBe("/trunk/目录");
    expect(joinRepositoryPath("/trunk", "hello @ world.txt")).toBe("/trunk/hello @ world.txt");
    expect(buildRepositoryUrl("https://svn.example.test/repo/", "/trunk/目录/hello @ world.txt"))
      .toBe("https://svn.example.test/repo/trunk/%E7%9B%AE%E5%BD%95/hello%20%40%20world.txt");
    expect(buildRepositoryUrl("https://svn.example.test/repo", "/literal%2Fname"))
      .toBe("https://svn.example.test/repo/literal%252Fname");

    for (const invalid of ["", "trunk", "/trunk//file", "/trunk/../file", "/trunk/./file", "/trunk\\file", "/trunk\nfile"]) {
      expect(() => normalizeRepositoryPath(invalid), invalid).toThrow(/repository path/i);
    }
    expect(() => joinRepositoryPath("/trunk", "../outside")).toThrow(/unsafe/i);
  });

  it("normalizes roots, checks containment by path segment, and supports explicit default ports", () => {
    expect(normalizeRepositoryRootUrl("svn://EXAMPLE.test:3690/repo/")).toBe("svn://example.test/repo");
    expect(repositoryRootsEqual("svn://EXAMPLE.test/repo/", "svn://example.test:3690/repo")).toBe(true);
    expect(repositoryUrlIsWithinRoot("svn://example.test/repo", "svn://example.test:3690/repo/trunk")).toBe(true);
    expect(repositoryUrlIsWithinRoot("svn://example.test/repo", "svn://example.test/repository/trunk")).toBe(false);
    expect(repositoryUrlIsWithinRoot("https://example.test/repo", "https://other.test/repo/trunk")).toBe(false);
  });

  it("accepts only HEAD or non-negative numeric revisions", () => {
    expect(parseRepositoryRevision(undefined)).toBe("HEAD");
    expect(parseRepositoryRevision("head")).toBe("HEAD");
    expect(parseRepositoryRevision("17")).toBe(17);
    expect(parseRepositoryRevision(3)).toBe(3);
    expect(parseRepositoryRevision(0)).toBe(0);
    expect(parseRepositoryRevision("0")).toBe(0);
    for (const invalid of [-1, "BASE", "1:2", "1.5"]) {
      expect(() => parseRepositoryRevision(invalid), String(invalid)).toThrow(/non-negative integer/i);
    }
  });
});

describe("repository browser XML parsing", () => {
  it("parses repository identity, directory entries, locks, and mime type", () => {
    expect(parseRepositoryBrowserInfoXml(infoXml({
      kind: "file",
      url: "https://svn.example.test/repo/trunk/file.txt",
      size: 12,
    }))).toEqual({
      kind: "file",
      url: "https://svn.example.test/repo/trunk/file.txt",
      repositoryRoot: "https://svn.example.test/repo",
      repositoryUuid: "uuid-1",
      revision: 9,
      size: 12,
    });
    expect(parseRepositoryListXml(listXml())).toEqual([
      expect.objectContaining({
        kind: "file",
        name: "hello @ world.txt",
        size: 12,
        lastChangedRevision: 8,
        lock: expect.objectContaining({ owner: "alice", token: "token-1" }),
      }),
      expect.objectContaining({ kind: "dir", name: "目录", lastChangedRevision: 7 }),
    ]);
    expect(parseRepositoryMimeTypeXml(
      `<properties><target path="x"><property name="svn:mime-type">text/plain; charset=utf-8</property></target></properties>`,
    )).toBe("text/plain; charset=utf-8");
    expect(parseRepositoryMimeTypeXml(`<properties><target path="x" /></properties>`)).toBeUndefined();
  });
});

describe("RepositoryBrowser", () => {
  const identity = { repositoryRoot: "https://svn.example.test/repo", repositoryUuid: "uuid-1" };

  it("pins HEAD once, forwards scoped credentials, and lists encoded Unicode and at-sign names", async () => {
    const runner = new FakeRunner();
    runner.responses.push(
      response(infoXml({ url: identity.repositoryRoot })),
      response(infoXml({ url: `${identity.repositoryRoot}/trunk` })),
      response(listXml()),
    );
    const browser = new RepositoryBrowser(runner);
    const credentials: SvnCredentials = {
      username: "test-user",
      password: Buffer.from("temporary-test-password"),
      repositoryRoot: identity.repositoryRoot,
    };
    try {
      const listing = await browser.list(identity, { path: "/trunk" }, { credentials });
      expect(listing).toMatchObject({ path: "/trunk", revision: 9, pegRevision: 9, parentPath: "/" });
      expect(listing.entries.map((entry) => entry.name)).toEqual(["目录", "hello @ world.txt"]);
      expect(listing.entries[0]).toMatchObject({
        path: "/trunk/目录",
        url: "https://svn.example.test/repo/trunk/%E7%9B%AE%E5%BD%95",
      });
      expect(listing.entries[1]).toMatchObject({
        path: "/trunk/hello @ world.txt",
        url: "https://svn.example.test/repo/trunk/hello%20%40%20world.txt",
      });
      expect(runner.calls).toHaveLength(3);
      expect(runner.calls[0]!.args).toContain("HEAD");
      expect(runner.calls[1]!.args.at(-1)).toBe("https://svn.example.test/repo/trunk@9");
      expect(runner.calls[2]!.args).toEqual(expect.arrayContaining(["--revision", "9"]));
      expect(runner.calls[2]!.args).not.toContain("HEAD");
      expect(runner.calls.every((call) => call.options?.credentials === credentials)).toBe(true);
    } finally {
      credentials.password.fill(0);
    }
  });

  it("uses explicit operative and peg revisions without a HEAD lookup", async () => {
    const runner = new FakeRunner();
    runner.responses.push(
      response(infoXml({ url: `${identity.repositoryRoot}/old-name`, revision: 2 })),
      response(`<lists><list path="old-name"><entry kind="file"><name>old.txt</name><size>3</size><commit revision="2"><author>a</author><date>d</date></commit></entry></list></lists>`),
    );
    const browser = new RepositoryBrowser(runner);
    const listing = await browser.list(identity, { path: "/new-name", revision: 2, pegRevision: 5 });
    expect(listing).toMatchObject({ revision: 2, pegRevision: 5, resolvedUrl: `${identity.repositoryRoot}/old-name` });
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]!.args.at(-1)).toBe(`${identity.repositoryRoot}/new-name@5`);
    expect(runner.calls[1]!.args).toEqual(expect.arrayContaining(["--revision", "2"]));
  });

  it("rejects mismatched credential scope before contacting SVN", async () => {
    const runner = new FakeRunner();
    const browser = new RepositoryBrowser(runner);
    const credentials: SvnCredentials = {
      username: "test-user",
      password: Buffer.from("temporary-test-password"),
      repositoryRoot: "https://other.example.test/repo",
    };
    try {
      await expect(browser.list(identity, {}, { credentials })).rejects.toThrow(/different repository root/i);
      expect(runner.calls).toEqual([]);
    } finally {
      credentials.password.fill(0);
    }
  });

  it("rejects UUID and URL containment mismatches returned by svn info", async () => {
    const uuidRunner = new FakeRunner();
    uuidRunner.responses.push(response(infoXml({ url: identity.repositoryRoot, uuid: "other-uuid" })));
    await expect(new RepositoryBrowser(uuidRunner).list(identity)).rejects.toThrow(/UUID changed/i);

    const escapeRunner = new FakeRunner();
    escapeRunner.responses.push(response(infoXml({ url: "https://svn.example.test/repository", root: identity.repositoryRoot })));
    await expect(new RepositoryBrowser(escapeRunner).list(identity)).rejects.toThrow(/outside/i);
  });

  it("returns binary and over-limit metadata without reading repository content", async () => {
    const binaryRunner = new FakeRunner();
    binaryRunner.responses.push(
      response(infoXml({ kind: "file", url: `${identity.repositoryRoot}/image.bin`, size: 4 })),
      response(`<properties><target path="x"><property name="svn:mime-type">application/octet-stream</property></target></properties>`),
    );
    const binary = await new RepositoryBrowser(binaryRunner).file(identity, {
      path: "/image.bin",
      revision: 2,
      pegRevision: 2,
    });
    expect(binary).toMatchObject({ binary: true, tooLarge: false, contentKind: "binary", size: 4 });
    expect(binaryRunner.calls).toHaveLength(2);

    const largeRunner = new FakeRunner();
    largeRunner.responses.push(
      response(infoXml({ kind: "file", url: `${identity.repositoryRoot}/large.txt`, size: 101 })),
      response(`<properties><target path="x"><property name="svn:mime-type">text/plain</property></target></properties>`),
    );
    const large = await new RepositoryBrowser(largeRunner, { maxFileBytes: 100 }).file(identity, {
      path: "/large.txt",
      revision: 2,
      pegRevision: 2,
    });
    expect(large).toMatchObject({ binary: false, tooLarge: true, contentKind: "text", size: 101 });
    expect(largeRunner.calls).toHaveLength(2);

    for (const [name, signature] of [
      ["document.pdf", Buffer.from("%PDF-1.7\nASCII payload without NUL\n", "ascii")],
      ["archive.rar", Buffer.from("Rar!", "ascii")],
      ["archive.7z", Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])],
      ["audio.ogg", Buffer.from("OggS", "ascii")],
    ] as const) {
      const signatureRunner = new FakeRunner();
      signatureRunner.responses.push(
        response(infoXml({ kind: "file", url: `${identity.repositoryRoot}/${name}`, size: signature.length })),
        response(`<properties><target path="x"></target></properties>`),
        response("", signature),
      );
      const signatureBinary = await new RepositoryBrowser(signatureRunner).file(identity, {
        path: `/${name}`,
        revision: 2,
        pegRevision: 2,
      });
      expect(signatureBinary).toMatchObject({ binary: true, tooLarge: false, contentKind: "binary" });
    }
  });

  it("reads raw UTF-8 text with stable metadata and passes cancellation to cat", async () => {
    const runner = new FakeRunner();
    const content = Buffer.from("line one\r\n第二行\r\n", "utf8");
    runner.responses.push(
      response(infoXml({ kind: "file", url: `${identity.repositoryRoot}/readme.txt`, size: content.length })),
      response(`<properties><target path="x"><property name="svn:mime-type">text/plain</property></target></properties>`),
      response("", content),
    );
    const controller = new AbortController();
    const preview = await new RepositoryBrowser(runner).file(identity, {
      path: "/readme.txt",
      revision: 2,
      pegRevision: 2,
    }, { signal: controller.signal });
    expect(preview).toMatchObject({
      binary: false,
      tooLarge: false,
      contentKind: "text",
      encoding: "utf8",
      eol: "crlf",
      text: "line one\r\n第二行\r\n",
      size: content.length,
    });
    expect(preview.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(runner.calls[2]!.options).toMatchObject({ outputEncoding: "buffer", signal: controller.signal });
    expect(runner.calls[2]!.args).toEqual(expect.arrayContaining(["cat", "--ignore-keywords", "--revision", "2"]));
  });

  it("reports pure CR repository text with the canonical line-ending style", async () => {
    const runner = new FakeRunner();
    const content = Buffer.from("line one\rline two\r", "utf8");
    runner.responses.push(
      response(infoXml({ kind: "file", url: `${identity.repositoryRoot}/classic.txt`, size: content.length })),
      response(`<properties><target path="x"><property name="svn:mime-type">text/plain</property></target></properties>`),
      response("", content),
    );

    const preview = await new RepositoryBrowser(runner).file(identity, {
      path: "/classic.txt",
      revision: 2,
      pegRevision: 2,
    });

    expect(preview).toMatchObject({
      binary: false,
      contentKind: "text",
      eol: "cr",
      text: "line one\rline two\r",
    });
  });

  it.each([
    ["UTF-8 BOM", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("\u0001\u0002\u0003\u0004payload", "utf8")])],
    ["UTF-16LE BOM", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("\u0001\u0002\u0003\u0004payload", "utf16le")])],
    [
      "UTF-16BE BOM",
      Buffer.concat([
        Buffer.from([0xfe, 0xff]),
        Buffer.from("\u0001\u0002\u0003\u0004payload", "utf16le").swap16(),
      ]),
    ],
  ])("classifies %s content with a high control-character ratio as binary", async (_label, content) => {
    const runner = new FakeRunner();
    runner.responses.push(
      response(infoXml({ kind: "file", url: `${identity.repositoryRoot}/control.dat`, size: content.length })),
      response(`<properties><target path="x"><property name="svn:mime-type">text/plain</property></target></properties>`),
      response("", content),
    );
    const preview = await new RepositoryBrowser(runner).file(identity, {
      path: "/control.dat",
      revision: 2,
      pegRevision: 2,
    });
    expect(preview).toMatchObject({ binary: true, tooLarge: false, contentKind: "binary" });
    expect(preview).not.toHaveProperty("text");
  });

  it("preserves the existing sparse-control threshold for decoded repository text", async () => {
    const runner = new FakeRunner();
    const text = `${"a".repeat(100)}\u0000`;
    const content = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
    runner.responses.push(
      response(infoXml({ kind: "file", url: `${identity.repositoryRoot}/sparse-control.txt`, size: content.length })),
      response(`<properties><target path="x"><property name="svn:mime-type">text/plain</property></target></properties>`),
      response("", content),
    );

    const preview = await new RepositoryBrowser(runner).file(identity, {
      path: "/sparse-control.txt",
      revision: 2,
      pegRevision: 2,
    });

    expect(preview).toMatchObject({
      binary: false,
      contentKind: "text",
      encoding: "utf8-bom",
      text,
    });
  });
});

describe("repository browser session identity", () => {
  it("rejects a retargeted working copy before forwarding credentials to repository commands", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-browser-identity-"));
    temporaryRoots.push(root);
    const normalizedRoot = root.replaceAll("\\", "/");
    const runner = new FakeRunner();
    runner.responses.push(response(`<info><entry kind="dir" path="${normalizedRoot}" revision="4"><url>https://other.example.test/repo/trunk</url><repository><root>https://other.example.test/repo</root><uuid>other-uuid</uuid></repository><wc-info><wcroot-abspath>${normalizedRoot}</wcroot-abspath></wc-info></entry></info>`));
    const credentials: SvnCredentials = { username: "reader", password: Buffer.from("temporary") };
    try {
      const service = new SvnService(runner as unknown as SvnRunner);
      await expect(service.repositoryList(root, { path: "/", revision: "HEAD" }, { credentials }, {
        workingCopyRoot: root,
        repositoryRoot: "https://svn.example.test/repo",
        repositoryUuid: "uuid-1",
        repositoryUrl: "https://svn.example.test/repo/trunk",
      })).rejects.toThrow(/identity changed/i);
      expect(runner.calls).toHaveLength(1);
      expect(runner.calls[0]?.args[0]).toBe("info");
    } finally {
      credentials.password.fill(0);
    }
  });
});
