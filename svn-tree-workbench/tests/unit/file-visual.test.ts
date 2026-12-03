import { describe, expect, it } from "vitest";
import { fileVisual, systemFileIconKey } from "../../ui/src/lib/file-visual.js";

describe("file type visuals", () => {
  it.each([
    ["main.cpp", "file-code", "code", "fileType.sourceCode"],
    ["settings.json", "json", "data", "fileType.jsonData"],
    ["project.ini", "settings-gear", "config", "fileType.configuration"],
    ["README.md", "markdown", "document", "fileType.markdownDocument"],
    ["cover.png", "file-media", "image", "fileType.image"],
    ["dialogue.wav", "music", "audio", "fileType.audio"],
    ["trailer.mp4", "device-camera-video", "video", "fileType.video"],
    ["bundle.zip", "file-zip", "archive", "fileType.archive"],
    ["cache.sqlite", "database", "database", "fileType.database"],
    ["manual.pdf", "file-pdf", "pdf", "fileType.pdfDocument"],
    ["ability.uasset", "package", "unreal-asset", "fileType.unrealAsset"],
    ["world.umap", "project", "unreal-map", "fileType.unrealMap"],
    ["runtime.dll", "file-binary", "binary", "fileType.binary"],
  ])("maps %s to a distinct semantic icon, color tone, and localized label key", (name, icon, tone, labelKey) => {
    expect(fileVisual(name, false)).toMatchObject({ icon, tone, labelKey });
  });

  it("uses open and closed folder visuals", () => {
    expect(fileVisual("Source", true, false)).toMatchObject({ icon: "folder", tone: "folder", labelKey: "fileType.folder" });
    expect(fileVisual("Source", true, true)).toMatchObject({ icon: "folder-opened", tone: "folder", labelKey: "fileType.folder" });
  });

  it("derives generic system icon keys without enumerating file types", () => {
    expect(systemFileIconKey("README.MD", false)).toBe("ext:.md");
    expect(systemFileIconKey("archive.part.custom", false)).toBe("ext:.custom");
    expect(systemFileIconKey("Makefile", false)).toBe("file");
    expect(systemFileIconKey("Source", true, false)).toBe("folder:closed");
    expect(systemFileIconKey("Source", true, true)).toBe("folder:open");
  });
});
