import { it, expect } from "vitest";
import { clampPercent, isByteCount } from "../src/metrics.ts";

it("clampPercent: bounds are inclusive, everything outside is null", () => {
  expect(clampPercent(0)).toBe(0);
  expect(clampPercent(49.999)).toBe(49.999);
  expect(clampPercent(100)).toBe(100);
  expect(clampPercent(-0.001)).toBeNull();
  expect(clampPercent(100.001)).toBeNull();
  expect(clampPercent(Number.NaN)).toBeNull();
  expect(clampPercent(Number.POSITIVE_INFINITY)).toBeNull();
});

it("isByteCount: valid zeros stay valid; negatives and non-integers do not", () => {
  expect(isByteCount(0)).toBe(true);
  expect(isByteCount(1)).toBe(true);
  expect(isByteCount(2 ** 53 - 1)).toBe(true);
  expect(isByteCount(-1)).toBe(false);
  expect(isByteCount(1.5)).toBe(false);
  expect(isByteCount(2 ** 53)).toBe(false);
  expect(isByteCount(Number.NaN)).toBe(false);
});
