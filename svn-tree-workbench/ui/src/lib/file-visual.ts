import type { MessageKey } from "../i18n/types.js";

export type FileVisualTone =
  | "folder"
  | "code"
  | "data"
  | "config"
  | "document"
  | "text"
  | "image"
  | "audio"
  | "video"
  | "archive"
  | "binary"
  | "database"
  | "pdf"
  | "unreal-asset"
  | "unreal-map"
  | "default";

export interface FileVisual {
  icon: string;
  tone: FileVisualTone;
  labelKey: MessageKey;
}

export function systemFileIconKey(name: string, directory: boolean, expanded = false): string {
  if (directory) return expanded ? "folder:open" : "folder:closed";
  const baseName = name.split(/[\\/]/).at(-1)?.trim() ?? "";
  const dot = baseName.lastIndexOf(".");
  if (dot <= 0 || dot === baseName.length - 1) return "file";
  const extension = baseName.slice(dot).normalize("NFC").toLocaleLowerCase();
  if (extension.length > 65 || /[\\/:\0\r\n\t]/u.test(extension)) return "file";
  return `ext:${extension}`;
}

const EXTENSIONS: Array<{ values: Set<string>; visual: FileVisual }> = [
  {
    values: new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "c", "cc", "cpp", "cxx", "h", "hh", "hpp", "cs", "java", "py", "lua", "go", "rs", "swift", "kt", "kts", "sh", "ps1", "bat", "cmd"]),
    visual: { icon: "file-code", tone: "code", labelKey: "fileType.sourceCode" },
  },
  { values: new Set(["json", "jsonc"]), visual: { icon: "json", tone: "data", labelKey: "fileType.jsonData" } },
  {
    values: new Set(["yaml", "yml", "toml", "ini", "cfg", "conf", "xml", "uplugin", "uproject", "target", "build"]),
    visual: { icon: "settings-gear", tone: "config", labelKey: "fileType.configuration" },
  },
  { values: new Set(["md", "mdx"]), visual: { icon: "markdown", tone: "document", labelKey: "fileType.markdownDocument" } },
  { values: new Set(["txt", "log", "csv", "tsv", "rst"]), visual: { icon: "file-text", tone: "text", labelKey: "fileType.textDocument" } },
  {
    values: new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp", "tga", "exr", "hdr"]),
    visual: { icon: "file-media", tone: "image", labelKey: "fileType.image" },
  },
  { values: new Set(["wav", "mp3", "ogg", "flac", "aac", "m4a"]), visual: { icon: "music", tone: "audio", labelKey: "fileType.audio" } },
  { values: new Set(["mp4", "mov", "avi", "webm", "mkv"]), visual: { icon: "device-camera-video", tone: "video", labelKey: "fileType.video" } },
  { values: new Set(["zip", "7z", "rar", "tar", "gz", "bz2", "pak"]), visual: { icon: "file-zip", tone: "archive", labelKey: "fileType.archive" } },
  { values: new Set(["db", "sqlite", "sqlite3", "sql"]), visual: { icon: "database", tone: "database", labelKey: "fileType.database" } },
  { values: new Set(["pdf"]), visual: { icon: "file-pdf", tone: "pdf", labelKey: "fileType.pdfDocument" } },
  { values: new Set(["uasset"]), visual: { icon: "package", tone: "unreal-asset", labelKey: "fileType.unrealAsset" } },
  { values: new Set(["umap"]), visual: { icon: "project", tone: "unreal-map", labelKey: "fileType.unrealMap" } },
  {
    values: new Set(["exe", "dll", "lib", "pdb", "bin", "so", "dylib", "class", "wasm"]),
    visual: { icon: "file-binary", tone: "binary", labelKey: "fileType.binary" },
  },
];

export function fileVisual(name: string, directory: boolean, expanded = false): FileVisual {
  if (directory) return { icon: expanded ? "folder-opened" : "folder", tone: "folder", labelKey: "fileType.folder" };
  const lowerName = name.toLocaleLowerCase();
  if (["makefile", "dockerfile", "cmakelists.txt"].includes(lowerName)) {
    return { icon: "file-code", tone: "code", labelKey: "fileType.sourceCode" };
  }
  const extension = lowerName.includes(".") ? lowerName.split(".").at(-1) ?? "" : "";
  return EXTENSIONS.find((entry) => entry.values.has(extension))?.visual ?? { icon: "file", tone: "default", labelKey: "fileType.file" };
}
