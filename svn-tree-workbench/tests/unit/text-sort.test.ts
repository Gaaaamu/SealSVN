import { describe, expect, it } from "vitest";
import {
  compareCaseInsensitiveText,
  compareNaturalCaseInsensitiveText,
  compareText,
} from "../../server/src/text-sort.js";
import {
  compareCaseInsensitiveText as compareUiCaseInsensitiveText,
  compareNaturalCaseInsensitiveText as compareUiNaturalCaseInsensitiveText,
  compareText as compareUiText,
} from "../../ui/src/lib/text-sort.js";

const corpus = [
  "Working Copy/src/File-0010.uasset",
  "working copy/src/file-2.uasset",
  "External 资源/文件/File-0001.uasset",
  "External 资源/ümlaut/file-0011.uasset",
  "working copy/src/File-0002.uasset",
  "Working Copy/src/file-10.uasset",
];

function sortedWith(comparator: (left: string, right: string) => number): string[] {
  return [...corpus].sort(comparator);
}

describe("shared text collators", () => {
  it("preserves localeCompare ordering for server and UI case-insensitive paths", () => {
    const legacy = sortedWith((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" }));
    expect(sortedWith(compareCaseInsensitiveText)).toEqual(legacy);
    expect(sortedWith(compareUiCaseInsensitiveText)).toEqual(legacy);
  });

  it("preserves default and natural localeCompare ordering", () => {
    const defaultLegacy = sortedWith((left, right) => left.localeCompare(right));
    const naturalLegacy = sortedWith((left, right) =>
      left.localeCompare(right, undefined, { numeric: true, sensitivity: "base" }));
    expect(sortedWith(compareText)).toEqual(defaultLegacy);
    expect(sortedWith(compareUiText)).toEqual(defaultLegacy);
    expect(sortedWith(compareNaturalCaseInsensitiveText)).toEqual(naturalLegacy);
    expect(sortedWith(compareUiNaturalCaseInsensitiveText)).toEqual(naturalLegacy);
  });
});
