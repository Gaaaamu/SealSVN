import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConflictArtifactSecurityError,
  ConflictMarkerParseError,
  applyConflictMarkerResolution,
  collectConflictArtifactReferences,
  encodeConflictText,
  inspectConflictBuffer,
  loadConflictDocumentFromInfoXml,
  parseConflictInfoXml,
  normalizeConflictResultEol,
  parseConflictMarkerHunks,
  resolveConflictMarkers,
} from "../../server/src/conflicts.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function xmlPath(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function conflictXml(
  root: string,
  victim: string,
  conflicts: string,
  treeConflict = "",
): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <info><entry kind="file" path="${xmlPath(path.basename(victim))}" revision="4">
      <wc-info><wcroot-abspath>${xmlPath(root)}</wcroot-abspath></wc-info>
      ${conflicts}
      ${treeConflict}
    </entry></info>`;
}

function textConflictXml(base: string, mine: string, incoming: string): string {
  return `<conflict operation="update" type="text">
    <version side="source-left" kind="file" path-in-repos="trunk/file.txt" repos-url="file:///repo" revision="3"/>
    <version side="source-right" kind="file" path-in-repos="trunk/file.txt" repos-url="file:///repo" revision="4"/>
    <prev-base-file>${xmlPath(base)}</prev-base-file>
    <prev-wc-file>${xmlPath(mine)}</prev-wc-file>
    <cur-base-file>${xmlPath(incoming)}</cur-base-file>
  </conflict>`;
}

describe("SVN conflict XML parsing", () => {
  it("parses and deduplicates real combined text/property metadata without guessing filenames", () => {
    const root = path.resolve("conflict-parser-fixture");
    const victim = path.join(root, "file.txt");
    const base = path.join(root, "server-chosen.base-artifact");
    const mine = path.join(root, "server-chosen.local-artifact");
    const incoming = path.join(root, "server-chosen.incoming-artifact");
    const reject = path.join(root, "server-chosen.property-artifact");
    const textConflict = textConflictXml(base, mine, incoming);
    const propertyConflict = `<conflict operation="update" type="property">
      <version side="source-left" kind="file" revision="3"/>
      <version side="source-right" kind="file" revision="4"/>
      <prop-file>${xmlPath(reject)}</prop-file>
    </conflict>`;
    const parsed = parseConflictInfoXml(
      conflictXml(root, victim, `${textConflict}${propertyConflict}${textConflict}${propertyConflict}`),
      victim,
    );

    expect(parsed).toMatchObject({
      victimPath: victim,
      workingCopyRoot: root,
      aspects: ["text", "property"],
      classification: "combined",
    });
    expect(parsed.textConflicts).toHaveLength(1);
    expect(parsed.propertyConflicts).toHaveLength(1);
    expect(parsed.textConflicts[0]).toMatchObject({
      previousBasePath: base,
      previousWorkingPath: mine,
      currentBasePath: incoming,
    });
    expect(parsed.propertyConflicts[0]?.rejectPath).toBe(reject);
    expect(collectConflictArtifactReferences(parsed)).toEqual([
      { role: "working", path: victim },
      { role: "base", path: base },
      { role: "mine", path: mine },
      { role: "incoming", path: incoming },
      { role: "property-reject", path: reject },
    ]);
  });

  it("parses tree-conflict attributes and both source versions", () => {
    const root = path.resolve("tree-conflict-parser-fixture");
    const victim = path.join(root, "tree.txt");
    const tree = `<tree-conflict kind="file" reason="edit" victim="tree.txt" action="delete" operation="update">
      <version side="source-left" kind="file" path-in-repos="trunk/tree.txt" repos-url="file:///repo" revision="3"/>
      <version side="source-right" kind="none" path-in-repos="trunk/tree.txt" repos-url="file:///repo" revision="4"/>
    </tree-conflict>`;
    const parsed = parseConflictInfoXml(conflictXml(root, victim, "", tree), victim);

    expect(parsed.classification).toBe("tree");
    expect(parsed.treeConflicts).toEqual([expect.objectContaining({
      operation: "update",
      action: "delete",
      reason: "edit",
      kind: "file",
      victim: "tree.txt",
      versions: [
        expect.objectContaining({ side: "source-left", revision: 3 }),
        expect.objectContaining({ side: "source-right", revision: 4 }),
      ],
    })]);
    const directoryParsed = parseConflictInfoXml(
      conflictXml(root, victim, "", tree).replace('<entry kind="file"', '<entry kind="dir"'),
      victim,
    );
    expect(collectConflictArtifactReferences(directoryParsed)).toEqual([]);
  });
});

describe("conflict text encoding and line endings", () => {
  it("recognizes UTF-8, BOM UTF-8, UTF-16LE, UTF-16BE, and lossless native text", () => {
    expect(inspectConflictBuffer(Buffer.from("one\r\ntwo\r\n", "utf8"))).toMatchObject({
      kind: "text",
      encoding: "utf8",
      eol: "crlf",
    });

    for (const encoding of ["utf8-bom", "utf16le", "utf16be"] as const) {
      const bytes = encodeConflictText("中文\nnext\n", encoding);
      const inspection = inspectConflictBuffer(bytes);
      expect(inspection).toMatchObject({ kind: "text", encoding, eol: "lf", text: "中文\nnext\n" });
      if (inspection.kind === "text") expect(encodeConflictText(inspection.text, inspection.encoding)).toEqual(bytes);
    }

    expect(inspectConflictBuffer(Buffer.from([0x63, 0x61, 0x66, 0xe9]), { nativeEncoding: "windows-1252" }))
      .toMatchObject({ kind: "text", encoding: "native", text: "café", eol: "none" });
  });

  it("reports mixed EOL, binary content, unsupported UTF-32, and oversized text", () => {
    expect(inspectConflictBuffer(Buffer.from("one\r\ntwo\nthree\r", "utf8"))).toMatchObject({
      kind: "text",
      eol: "mixed",
      reason: expect.stringMatching(/mixed line endings.*external merge editor/i),
    });
    expect(inspectConflictBuffer(Buffer.from("one\rtwo\rthree\r", "utf8"))).toMatchObject({
      kind: "text",
      eol: "mixed",
      reason: expect.stringMatching(/CR-only line endings.*external merge editor/i),
    });
    for (const signature of [
      Buffer.from("%PDF-1.7", "ascii"),
      Buffer.from("Rar!", "ascii"),
      Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]),
      Buffer.from("OggS", "ascii"),
    ]) {
      expect(inspectConflictBuffer(signature)).toMatchObject({ kind: "binary" });
    }
    expect(inspectConflictBuffer(Buffer.from([0x61, 0x00, 0x62]))).toMatchObject({ kind: "binary" });
    const bomWithSparseNul = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(`${"a".repeat(100)}\u0000`, "utf8"),
    ]);
    expect(inspectConflictBuffer(bomWithSparseNul)).toMatchObject({
      kind: "binary",
      reason: "The file contains binary control characters.",
    });
    expect(inspectConflictBuffer(Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00])))
      .toMatchObject({ kind: "binary", reason: expect.stringContaining("UTF-32") });
    expect(inspectConflictBuffer(Buffer.from([0xef, 0xbb, 0xbf, 0xff])))
      .toMatchObject({ kind: "binary", reason: expect.stringContaining("invalid UTF-8") });
    expect(inspectConflictBuffer(Buffer.from([0xff, 0xfe, 0x41])))
      .toMatchObject({ kind: "binary", reason: expect.stringContaining("incomplete code unit") });
    expect(inspectConflictBuffer(Buffer.from("12345"), { maxTextBytes: 4 }))
      .toMatchObject({ kind: "too-large", byteLength: 5 });
  });

  it("refuses lossy writes through a native encoding", () => {
    expect(() => encodeConflictText("not representable: 你", "native", "windows-1252")).toThrow(/losslessly/i);
  });

  it("refuses invalid Unicode instead of silently writing replacement characters", () => {
    for (const encoding of ["utf8", "utf8-bom", "utf16le", "utf16be"] as const) {
      expect(() => encodeConflictText("broken high surrogate: \ud800", encoding)).toThrow(/losslessly/i);
      expect(() => encodeConflictText("broken low surrogate: \udc00", encoding)).toThrow(/losslessly/i);
    }
  });

  it("preserves uniform working-file line endings after textarea normalization", () => {
    expect(normalizeConflictResultEol("one\ntwo\n", "crlf")).toBe("one\r\ntwo\r\n");
    expect(normalizeConflictResultEol("one\r\ntwo\r\n", "lf")).toBe("one\ntwo\n");
    expect(() => normalizeConflictResultEol("one\r\ntwo\n", "mixed")).toThrow(/external merge editor/i);
  });
});

describe("standard conflict markers", () => {
  const marked = [
    "header\r\n",
    "<<<<<<< .mine\r\n",
    "mine\r\n",
    "||||||| .r3\r\n",
    "base\r\n",
    "=======\r\n",
    "incoming\r\n",
    ">>>>>>> .r4\r\n",
    "footer\r\n",
  ].join("");

  it("parses diff3 labels and applies Mine, Incoming, or Both while preserving EOL", () => {
    const hunks = parseConflictMarkerHunks(marked);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]).toMatchObject({
      mine: "mine\r\n",
      base: "base\r\n",
      incoming: "incoming\r\n",
      labels: { mine: ".mine", base: ".r3", incoming: ".r4" },
    });
    expect(applyConflictMarkerResolution(marked, hunks, "mine")).toBe("header\r\nmine\r\nfooter\r\n");
    expect(resolveConflictMarkers(marked, "incoming")).toBe("header\r\nincoming\r\nfooter\r\n");
    expect(resolveConflictMarkers(marked, "both")).toBe("header\r\nmine\r\nincoming\r\nfooter\r\n");
  });

  it("resolves multiple ordinary two-way hunks from the end without shifting offsets", () => {
    const first = "<<<<<<< mine\nA\n=======\nB\n>>>>>>> incoming\n";
    const second = "<<<<<<< mine\nC\n=======\nD\n>>>>>>> incoming\n";
    expect(resolveConflictMarkers(`before\n${first}middle\n${second}after\n`, "incoming"))
      .toBe("before\nB\nmiddle\nD\nafter\n");
  });

  it("rejects malformed or overlapping marker data", () => {
    expect(() => parseConflictMarkerHunks("<<<<<<< mine\nlocal\n=======\nincoming\n"))
      .toThrow(ConflictMarkerParseError);
    const hunks = parseConflictMarkerHunks(marked);
    expect(() => applyConflictMarkerResolution(marked, [hunks[0]!, hunks[0]!], "mine"))
      .toThrow(/overlap/i);
  });
});

describe("conflict artifact safety and state tokens", () => {
  it("loads XML-named artifacts, preserves text metadata, and invalidates the token on any byte change", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "conflict-loader-unit-"));
    temporaryRoots.push(root);
    const victim = path.join(root, "file.txt");
    const base = path.join(root, "artifact.base");
    const mine = path.join(root, "artifact.mine");
    const incoming = path.join(root, "artifact.incoming");
    const reject = path.join(root, "artifact.prej");
    await Promise.all([
      writeFile(victim, "<<<<<<< .mine\r\nmine\r\n=======\r\nincoming\r\n>>>>>>> .r4\r\n", "utf8"),
      writeFile(base, "base\r\n", "utf8"),
      writeFile(mine, "mine\r\n", "utf8"),
      writeFile(incoming, "incoming\r\n", "utf8"),
      writeFile(reject, "property conflict\r\n", "utf8"),
    ]);
    const xml = conflictXml(root, victim, `${textConflictXml(base, mine, incoming)}
      <conflict operation="update" type="property"><prop-file>${xmlPath(reject)}</prop-file></conflict>`);
    const first = await loadConflictDocumentFromInfoXml(xml, victim, root);
    expect(first.artifacts).toHaveLength(5);
    expect(first.artifacts.every((artifact) => artifact.sha256?.length === 64)).toBe(true);
    expect(first.artifacts.find((artifact) => artifact.role === "working")).toMatchObject({
      state: "text",
      encoding: "utf8",
      eol: "crlf",
    });

    let previousToken = first.stateToken;
    for (const [index, artifactPath] of [victim, base, mine, incoming, reject].entries()) {
      await writeFile(artifactPath, `changed artifact ${index}\r\n`, "utf8");
      const changed = await loadConflictDocumentFromInfoXml(xml, victim, root);
      expect(changed.stateToken).not.toBe(previousToken);
      previousToken = changed.stateToken;
    }
  });

  it("withholds oversized artifacts without reading the whole file for a hash", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "conflict-large-unit-"));
    temporaryRoots.push(root);
    const victim = path.join(root, "file.txt");
    const mine = path.join(root, "artifact.mine");
    await writeFile(victim, "working", "utf8");
    await writeFile(mine, "large artifact", "utf8");
    const xml = conflictXml(root, victim, `<conflict operation="update" type="text"><prev-wc-file>${xmlPath(mine)}</prev-wc-file></conflict>`);
    const snapshot = await loadConflictDocumentFromInfoXml(xml, victim, root, { maxTextBytes: 4 });
    expect(snapshot.artifacts.find((artifact) => artifact.role === "mine")).toMatchObject({
      state: "too-large",
      byteLength: 14,
    });
    expect(snapshot.artifacts.find((artifact) => artifact.role === "mine")?.sha256).toBeUndefined();
  });

  it("caps aggregate conflict text even when every artifact is individually small", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "conflict-budget-unit-"));
    temporaryRoots.push(root);
    const victim = path.join(root, "file.txt");
    const base = path.join(root, "artifact.base");
    const mine = path.join(root, "artifact.mine");
    const incoming = path.join(root, "artifact.incoming");
    await Promise.all([
      writeFile(victim, "working", "utf8"),
      writeFile(base, "base", "utf8"),
      writeFile(mine, "mine", "utf8"),
      writeFile(incoming, "incoming", "utf8"),
    ]);
    const xml = conflictXml(root, victim, textConflictXml(base, mine, incoming));
    const snapshot = await loadConflictDocumentFromInfoXml(xml, victim, root, {
      maxTextBytes: 32,
      maxDocumentTextBytes: 12,
    });
    expect(snapshot.artifacts.filter((artifact) => artifact.state === "text").map((artifact) => artifact.role)).toEqual([
      "working",
      "base",
    ]);
    expect(snapshot.artifacts.find((artifact) => artifact.role === "mine")).toMatchObject({ state: "too-large" });
  });

  it("represents missing XML artifacts explicitly but rejects paths outside the WC", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "conflict-missing-unit-"));
    temporaryRoots.push(root);
    const victim = path.join(root, "file.txt");
    const missing = path.join(root, "gone.mine");
    await writeFile(victim, "working", "utf8");
    const missingXml = conflictXml(root, victim, `<conflict operation="update" type="text"><prev-wc-file>${xmlPath(missing)}</prev-wc-file></conflict>`);
    const snapshot = await loadConflictDocumentFromInfoXml(missingXml, victim, root);
    expect(snapshot.artifacts.find((artifact) => artifact.role === "mine")).toMatchObject({ state: "missing" });

    const outside = path.join(path.dirname(root), "outside.mine");
    const outsideXml = conflictXml(root, victim, `<conflict operation="update" type="text"><prev-wc-file>${xmlPath(outside)}</prev-wc-file></conflict>`);
    await expect(loadConflictDocumentFromInfoXml(outsideXml, victim, root))
      .rejects.toThrow(ConflictArtifactSecurityError);

    const otherRoot = await mkdtemp(path.join(os.tmpdir(), "conflict-other-root-unit-"));
    temporaryRoots.push(otherRoot);
    await expect(loadConflictDocumentFromInfoXml(missingXml, victim, otherRoot))
      .rejects.toThrow(ConflictArtifactSecurityError);
  });

  it("rejects a conflict artifact reached through a symlink or junction ancestor", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "conflict-link-unit-"));
    temporaryRoots.push(root);
    const victim = path.join(root, "file.txt");
    const realDirectory = path.join(root, "real");
    const linkedDirectory = path.join(root, "linked");
    await mkdir(realDirectory);
    await writeFile(victim, "working", "utf8");
    await writeFile(path.join(realDirectory, "artifact.mine"), "mine", "utf8");
    try {
      await symlink(realDirectory, linkedDirectory, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      throw error;
    }
    const linkedArtifact = path.join(linkedDirectory, "artifact.mine");
    const xml = conflictXml(root, victim, `<conflict operation="update" type="text"><prev-wc-file>${xmlPath(linkedArtifact)}</prev-wc-file></conflict>`);
    await expect(loadConflictDocumentFromInfoXml(xml, victim, root))
      .rejects.toThrow(ConflictArtifactSecurityError);
  });
});
