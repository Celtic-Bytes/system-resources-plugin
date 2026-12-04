import { it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed package.json is loosely typed on purpose
function readPackageJson(): Record<string, any> {
  return JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed package-lock.json is loosely typed on purpose
function readLockfile(): Record<string, any> {
  return JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
}

it("package.json: identity, privacy, and version", () => {
  const pkg = readPackageJson();
  expect(pkg.name).toBe("system-resources");
  // Stable X.Y.Z with no leading-zero components. The exact version is
  // bumped by the maintainer per release (see docs/releases.md), so it is
  // asserted as a format here, not hardcoded.
  expect(pkg.version).toMatch(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/);
  expect(pkg.private).toBe(true);
  expect(pkg.license).toBe("GPL-3.0-only");
  expect(pkg.type).toBe("module");
});

it("package.json: TUI-only export declared (src/tui.tsx lands in phase 2)", () => {
  const pkg = readPackageJson();
  expect(pkg.exports["./tui"]).toBe("./src/tui.tsx");
  expect(Object.keys(pkg.exports)).toEqual(["./tui"]);
});

it("package.json: files whitelist is limited to src; no prototype or tests listed", () => {
  const pkg = readPackageJson();
  expect(pkg.files).toEqual(["src"]);
  expect(!JSON.stringify(pkg.files).includes("prototype")).toBeTruthy();
  expect(!JSON.stringify(pkg.files).includes("tests")).toBeTruthy();
});

it("package.json: pinned SDK and peer runtime dependencies", () => {
  const pkg = readPackageJson();
  expect(pkg.dependencies["@opencode/plugin"]).toBe("2.4.3");
  expect(pkg.peerDependencies["@opentui/core"]).toBeTruthy();
  expect(pkg.peerDependencies["@opentui/solid"]).toBeTruthy();
  expect(pkg.peerDependencies["solid-js"]).toBeTruthy();
});

it("package-lock.json: name, version, and license stay coherent with package.json", () => {
  const pkg = readPackageJson();
  const lock = readLockfile();
  expect(lock.name).toBe(pkg.name);
  expect(lock.version).toBe(pkg.version);
  expect(lock.packages[""].name).toBe(pkg.name);
  expect(lock.packages[""].version).toBe(pkg.version);
  expect(lock.packages[""].license).toBe(pkg.license);
});
