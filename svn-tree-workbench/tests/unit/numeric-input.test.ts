import { describe, expect, it } from "vitest";
import { parseNonNegativeSafeInteger } from "../../ui/src/lib/numeric-input.js";

describe("UI non-negative integer parsing", () => {
  it.each([
    ["0", 0],
    ["0007", 7],
    [" 42 ", 42],
    [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
  ])("accepts %j without losing precision", (input, expected) => {
    expect(parseNonNegativeSafeInteger(input)).toBe(expected);
  });

  it.each([
    "",
    " ",
    "-1",
    "+1",
    "1.0",
    "1e2",
    String(Number.MAX_SAFE_INTEGER + 1),
    "999999999999999999999999999999",
    "１２",
  ])("rejects unsafe or non-decimal input %j", (input) => {
    expect(parseNonNegativeSafeInteger(input)).toBeUndefined();
  });
});
