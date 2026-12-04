import { it, expect, vi } from "vitest";
import {
  MEMINFO_PATH,
  PAGEFILE_BOUNDS,
  PAGEFILE_COMMAND,
  PAGEFILE_SCRIPT,
  SWAPUSAGE_BOUNDS,
  SWAPUSAGE_QUERY,
  parseMeminfo,
  parseMeminfoSwap,
  parsePageFileUsage,
  parseSwapusage,
  parseVmStat,
  readRam,
  readSwap,
  type MemoryDeps,
} from "../src/memory.ts";
import type { ExecOutcome } from "../src/exec.ts";

function memDeps(overrides: Partial<MemoryDeps> = {}): MemoryDeps {
  return {
    platform: "linux",
    totalMemory: () => 16 * 1024 ** 3,
    freeMemory: () => 8 * 1024 ** 3,
    readFile: vi.fn(async () => {
      throw new Error("no file");
    }),
    execFile: vi.fn(async (): Promise<ExecOutcome> => ({ ok: false, reason: "spawn-error" })),
    ...overrides,
  };
}

it("parseMeminfo: valid MemTotal/MemAvailable (kB → bytes)", () => {
  const text =
    "MemTotal:       16384000 kB\nMemFree:        1000000 kB\nMemAvailable:   12345000 kB\n";
  expect(parseMeminfo(text)).toEqual({
    totalBytes: 16384000 * 1024,
    availableBytes: 12345000 * 1024,
  });
});

it("parseMeminfo: CRLF and extra fields are tolerated", () => {
  const text =
    "MemTotal:       8388608 kB\r\nBuffers:          1000 kB\r\nMemAvailable:   4194304 kB\r\n";
  expect(parseMeminfo(text)).toEqual({
    totalBytes: 8388608 * 1024,
    availableBytes: 4194304 * 1024,
  });
});

it("parseMeminfo: missing MemAvailable (old kernel) → null", () => {
  expect(parseMeminfo("MemTotal:       16384000 kB\nMemFree:        1000000 kB\n")).toBeNull();
});

it("parseMeminfo: malformed or zero totals → null", () => {
  expect(parseMeminfo("MemTotal: garbage kB\nMemAvailable: 1 kB\n")).toBeNull();
  expect(parseMeminfo("MemTotal: 0 kB\nMemAvailable: 1 kB\n")).toBeNull();
  expect(parseMeminfo("MemTotal: 100 kB\n")).toBeNull();
});

it("parseVmStat: page size from the header and the documented used-page sum", () => {
  const text = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                                     512345.",
    "Pages active:                                  1234567.",
    "Pages inactive:                                1234567.",
    "Pages speculative:                               12345.",
    "Pages throttled:                                 1234.",
    "Pages wired down:                               100000.",
    "Pages purgeable:                                 20000.",
    '"Translation faults":                           9999999.',
    "File-backed pages:                              300000.",
    "Anonymous pages:                                400000.",
    "Pages stored in compressor:                     250000.",
    "Pages occupied by compressor:                   150000.",
    "Pageouts:                                         100.",
  ].join("\n");
  const parsed = parseVmStat(text);
  expect(parsed).not.toBeNull();
  expect(parsed!.pageSize).toBe(16384);
  // (internal + purgeable + wired + compressor) = (400000+20000+100000+150000) pages
  expect(parsed!.usedBytes).toBe(670000 * 16384);
});

it("parseVmStat: missing required counts or bad page size → null", () => {
  const withoutCompressor =
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n" +
    "Pages wired down: 1.\nPages purgeable: 2.\nAnonymous pages: 3.\n";
  expect(parseVmStat(withoutCompressor)).toBeNull();
  expect(
    parseVmStat("Mach Virtual Memory Statistics: (page size of 0 bytes)\nPages wired down: 1.\n"),
  ).toBeNull();
  expect(parseVmStat("no header here\nPages wired down: 1.\n")).toBeNull();
});

it("readRam: linux prefers /proc/meminfo", async () => {
  const deps = memDeps({
    readFile: vi.fn(async (path) => {
      if (path !== MEMINFO_PATH) throw new Error("unexpected path");
      return "MemTotal:       16384 kB\nMemAvailable:   12288 kB\n";
    }),
  });
  const ram = await readRam(deps, async () => false);
  expect(ram).toEqual({ usedBytes: 4096 * 1024, totalBytes: 16384 * 1024, kind: "physical" });
});

it("readRam: linux falls back to node:os when /proc/meminfo is unreadable", async () => {
  const deps = memDeps(); // readFile throws
  const ram = await readRam(deps, async () => false);
  expect(ram).toEqual({ usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, kind: "physical" });
});

it("readRam: linux falls back when MemAvailable is absent", async () => {
  const deps = memDeps({
    readFile: vi.fn(async () => "MemTotal:       16384 kB\nMemFree:        4096 kB\n"),
  });
  const ram = await readRam(deps, async () => false);
  expect(ram).toEqual({ usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, kind: "physical" });
});

it("readRam: darwin prefers vm_stat with node:os total; unified kind on Apple silicon", async () => {
  const deps = memDeps({
    platform: "darwin",
    execFile: vi.fn(async (file: string): Promise<ExecOutcome> =>
      file === "vm_stat"
        ? {
            ok: true,
            stdout:
              "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n" +
              "Pages wired down: 100.\nPages purgeable: 50.\nAnonymous pages: 350.\n" +
              "Pages occupied by compressor: 100.\n",
          }
        : { ok: false, reason: "spawn-error" },
    ),
  });
  const ram = await readRam(deps, async () => true);
  expect(ram).toEqual({ usedBytes: 600 * 16384, totalBytes: 16 * 1024 ** 3, kind: "unified" });
});

it("readRam: darwin falls back to node:os total-free when vm_stat fails", async () => {
  const deps = memDeps({ platform: "darwin" }); // execFile always fails
  const ram = await readRam(deps, async () => false);
  expect(ram).toEqual({ usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, kind: "physical" });
});

it("readRam: win32 uses node:os (GlobalMemoryStatusEx-backed)", async () => {
  const deps = memDeps({ platform: "win32" });
  const ram = await readRam(deps, async () => false);
  expect(ram).toEqual({ usedBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, kind: "physical" });
});

it("readRam: an invalid total is suppressed, never fabricated", async () => {
  const deps = memDeps({ totalMemory: () => 0, freeMemory: () => 0 });
  expect(await readRam(deps, async () => false)).toBeNull();
});

// ---------------------------------------------------------------------------
// Swap: Linux meminfo, macOS swapusage, Windows paging file (pure parsers)
// ---------------------------------------------------------------------------

it("parseMeminfoSwap: SwapTotal/SwapFree in kB → used = total − free", () => {
  // The real values of the verification workspace.
  const text =
    "SwapCached:        53076 kB\nSwapTotal:      66025428 kB\nSwapFree:       63199748 kB\n";
  expect(parseMeminfoSwap(text)).toEqual({
    usedBytes: (66025428 - 63199748) * 1024,
    totalBytes: 66025428 * 1024,
  });
});

it("parseMeminfoSwap: a valid zero usage is kept", () => {
  expect(parseMeminfoSwap("SwapTotal: 1000 kB\nSwapFree: 1000 kB\n")).toEqual({
    usedBytes: 0,
    totalBytes: 1000 * 1024,
  });
});

it("parseMeminfoSwap: missing fields → null (no swap source, never a guess)", () => {
  expect(parseMeminfoSwap("MemTotal: 16384000 kB\n")).toBeNull();
  expect(parseMeminfoSwap("SwapTotal: 66025428 kB\n")).toBeNull(); // no SwapFree
  expect(parseMeminfoSwap("SwapFree: 63199748 kB\n")).toBeNull(); // no SwapTotal
});

it("parseMeminfoSwap: zero total (no swap configured) → null, not a zero-fill", () => {
  expect(parseMeminfoSwap("SwapTotal: 0 kB\nSwapFree: 0 kB\n")).toBeNull();
});

it("parseMeminfoSwap: malformed fields or free > total → null", () => {
  expect(parseMeminfoSwap("SwapTotal: garbage kB\nSwapFree: 1 kB\n")).toBeNull();
  expect(parseMeminfoSwap("SwapTotal: 100 kB\nSwapFree: 200 kB\n")).toBeNull();
});

it("parseSwapusage: Apple `%.2f` + unit format, units are powers of 1024", () => {
  expect(parseSwapusage("total = 2048.00M  used = 512.00M  free = 1536.00M")).toEqual({
    usedBytes: 512 * 1024 ** 2,
    totalBytes: 2048 * 1024 ** 2,
  });
  // Case-insensitive units, G exponent, fractional values rounded to bytes.
  expect(parseSwapusage("total = 2.00g  used = 0.50g  free = 1.50g")).toEqual({
    usedBytes: Math.round(0.5 * 1024 ** 3),
    totalBytes: Math.round(2 * 1024 ** 3),
  });
  expect(parseSwapusage("total = 1024.00K  used = 1.00K  free = 1023.00K")).toEqual({
    usedBytes: 1024,
    totalBytes: 1024 * 1024,
  });
});

it("parseSwapusage: a valid zero usage is kept", () => {
  expect(parseSwapusage("total = 2048.00M  used = 0.00M  free = 2048.00M")).toEqual({
    usedBytes: 0,
    totalBytes: 2048 * 1024 ** 2,
  });
});

it("parseSwapusage: missing total/used, zero total, used > total, malformed → null", () => {
  expect(parseSwapusage("used = 512.00M  free = 1536.00M")).toBeNull(); // no total
  expect(parseSwapusage("total = 2048.00M  free = 1536.00M")).toBeNull(); // no used
  expect(parseSwapusage("total = 0.00M  used = 0.00M  free = 0.00M")).toBeNull(); // no swap
  expect(parseSwapusage("total = 512.00M  used = 1024.00M  free = 0.00M")).toBeNull(); // used > total
  expect(parseSwapusage("total = abcM  used = 1.00M")).toBeNull();
  expect(parseSwapusage("garbage")).toBeNull();
});

const PAGEFILE_ONE = '{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":32768,"CurrentUsage":1024}';
const PAGEFILE_TWO =
  '[{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":32768,"CurrentUsage":1024},' +
  '{"Name":"D:\\\\pagefile.sys","AllocatedBaseSize":16384,"CurrentUsage":0}]';

it("parsePageFileUsage: a single object and a multi-file array both aggregate", () => {
  // PowerShell emits ONE object (not an array) for a single paging file.
  expect(parsePageFileUsage(PAGEFILE_ONE)).toEqual({
    usedBytes: 1024 * 1024 ** 2,
    totalBytes: 32768 * 1024 ** 2,
  });
  // MiB sizes are summed over the physical paging files.
  expect(parsePageFileUsage(PAGEFILE_TWO)).toEqual({
    usedBytes: 1024 * 1024 ** 2,
    totalBytes: (32768 + 16384) * 1024 ** 2,
  });
});

it("parsePageFileUsage: a valid zero usage is kept", () => {
  expect(
    parsePageFileUsage(
      '[{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":32768,"CurrentUsage":0}]',
    ),
  ).toEqual({ usedBytes: 0, totalBytes: 32768 * 1024 ** 2 });
});

it("parsePageFileUsage: duplicate names are deduplicated case-insensitively", () => {
  // Identical duplicates (any casing) collapse instead of double-counting.
  const duplicated =
    '[{"Name":"c:\\\\pagefile.sys","AllocatedBaseSize":32768,"CurrentUsage":1024},' +
    '{"Name":"C:\\\\PAGEFILE.SYS","AllocatedBaseSize":32768,"CurrentUsage":1024}]';
  expect(parsePageFileUsage(duplicated)).toEqual({
    usedBytes: 1024 * 1024 ** 2,
    totalBytes: 32768 * 1024 ** 2,
  });
  // Conflicting duplicates are ambiguous: the whole aggregate is omitted.
  const conflicting =
    '[{"Name":"c:\\\\pagefile.sys","AllocatedBaseSize":32768,"CurrentUsage":1024},' +
    '{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":16384,"CurrentUsage":512}]';
  expect(parsePageFileUsage(conflicting)).toBeNull();
});

it("parsePageFileUsage: ANY malformed record omits the whole aggregate", () => {
  const malformedRecords = [
    '{"Name":"C:\\\\pagefile.sys","CurrentUsage":1024}', // no AllocatedBaseSize
    '{"AllocatedBaseSize":32768,"CurrentUsage":1024}', // no Name
    '{"Name":"","AllocatedBaseSize":32768,"CurrentUsage":1024}', // empty Name
    '{"Name":null,"AllocatedBaseSize":32768,"CurrentUsage":1024}', // non-string Name
    '{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":null,"CurrentUsage":1024}',
    '{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":true,"CurrentUsage":1024}', // coercion trap
    '{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":{},"CurrentUsage":1024}',
    '{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":"  ","CurrentUsage":1024}', // blank string
    '{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":"abc","CurrentUsage":1024}',
    '{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":-1,"CurrentUsage":1024}',
    '{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":1024.5,"CurrentUsage":1024}', // non-integer
  ];
  for (const record of malformedRecords) {
    expect(parsePageFileUsage(record), record).toBeNull();
  }
  // One malformed record inside an otherwise valid array omits everything:
  // a partial sum would be a misleading denominator.
  const mixed =
    '[{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":32768,"CurrentUsage":1024},' +
    '{"Name":"D:\\\\pagefile.sys","AllocatedBaseSize":null,"CurrentUsage":0}]';
  expect(parsePageFileUsage(mixed)).toBeNull();
  // Numeric strings ARE accepted (PowerShell can stringify sizes).
  expect(
    parsePageFileUsage(
      '[{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":"32768","CurrentUsage":"1024"}]',
    ),
  ).toEqual({ usedBytes: 1024 * 1024 ** 2, totalBytes: 32768 * 1024 ** 2 });
});

it("parsePageFileUsage: invalid JSON, empty input, empty array, zero total → null", () => {
  expect(parsePageFileUsage("")).toBeNull();
  expect(parsePageFileUsage("   ")).toBeNull();
  expect(parsePageFileUsage("not json")).toBeNull();
  expect(parsePageFileUsage("[]")).toBeNull();
  expect(
    parsePageFileUsage('[{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":0,"CurrentUsage":0}]'),
  ).toBeNull(); // no (or zero) paging file: absence, never a zero-fill
  expect(
    parsePageFileUsage(
      '[{"Name":"C:\\\\pagefile.sys","AllocatedBaseSize":1024,"CurrentUsage":2048}]',
    ),
  ).toBeNull(); // used > total: malformed
});

// ---------------------------------------------------------------------------
// readSwap: platform wiring (bounded, fixed queries; absence on failure)
// ---------------------------------------------------------------------------

it("readSwap: linux reads /proc/meminfo and never spawns a subprocess", async () => {
  const execSpy = vi.fn(async (): Promise<ExecOutcome> => ({ ok: false, reason: "spawn-error" }));
  const deps = memDeps({
    readFile: vi.fn(async (path) => {
      if (path !== MEMINFO_PATH) throw new Error(`unexpected path ${path}`);
      return "MemTotal: 16384000 kB\nMemAvailable: 12345000 kB\nSwapTotal: 66025428 kB\nSwapFree: 63199748 kB\n";
    }),
    execFile: execSpy,
  });
  expect(await readSwap(deps)).toEqual({
    usedBytes: (66025428 - 63199748) * 1024,
    totalBytes: 66025428 * 1024,
  });
  expect(execSpy).not.toHaveBeenCalled(); // no subprocess for swap on Linux
});

it("readSwap: linux without configured swap (zero total) is absence", async () => {
  const deps = memDeps({
    readFile: vi.fn(
      async () =>
        "MemTotal: 16384000 kB\nMemAvailable: 12345000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n",
    ),
  });
  expect(await readSwap(deps)).toBeNull();
});

it("readSwap: an unreadable source is absence, never a crash", async () => {
  expect(await readSwap(memDeps())).toBeNull(); // readFile throws
});

it("readSwap: darwin uses the fixed bounded `sysctl -n vm.swapusage` query", async () => {
  const execSpy = vi.fn(async (): Promise<ExecOutcome> => ({
    ok: true,
    stdout: "total = 2048.00M  used = 512.00M  free = 1536.00M",
  }));
  const deps = memDeps({ platform: "darwin", execFile: execSpy });
  expect(await readSwap(deps)).toEqual({
    usedBytes: 512 * 1024 ** 2,
    totalBytes: 2048 * 1024 ** 2,
  });
  expect(execSpy).toHaveBeenCalledWith("sysctl", SWAPUSAGE_QUERY, SWAPUSAGE_BOUNDS, undefined);
  expect(SWAPUSAGE_QUERY).toEqual(["-n", "vm.swapusage"]); // fixed query, no user input
  // A failed tool is absence.
  const failing = memDeps({ platform: "darwin" }); // execFile always fails
  expect(await readSwap(failing)).toBeNull();
});

it("readSwap: win32 uses the fixed bounded Win32_PageFileUsage PowerShell query", async () => {
  const execSpy = vi.fn(async (): Promise<ExecOutcome> => ({ ok: true, stdout: PAGEFILE_ONE }));
  const deps = memDeps({ platform: "win32", execFile: execSpy });
  expect(await readSwap(deps)).toEqual({
    usedBytes: 1024 * 1024 ** 2,
    totalBytes: 32768 * 1024 ** 2,
  });
  expect(execSpy).toHaveBeenCalledWith(
    "powershell.exe",
    PAGEFILE_COMMAND,
    PAGEFILE_BOUNDS,
    undefined,
  );
  // Fixed, no-shell invocation with the exact documented script.
  expect(PAGEFILE_COMMAND[0]).toBe("-NoProfile");
  expect(PAGEFILE_COMMAND).toContain(PAGEFILE_SCRIPT);
  expect(PAGEFILE_SCRIPT).toContain("Win32_PageFileUsage");
  // A failed tool or a malformed payload is absence.
  expect(await readSwap(memDeps({ platform: "win32" }))).toBeNull();
  const malformed = memDeps({
    platform: "win32",
    execFile: vi.fn(async (): Promise<ExecOutcome> => ({ ok: true, stdout: "garbage" })),
  });
  expect(await readSwap(malformed)).toBeNull();
});

it("readSwap: forwards the abort signal to the subprocess probes", async () => {
  const controller = new AbortController();
  const execSpy = vi.fn(async (): Promise<ExecOutcome> => ({ ok: false, reason: "aborted" }));
  expect(
    await readSwap(memDeps({ platform: "darwin", execFile: execSpy }), controller.signal),
  ).toBeNull();
  expect(execSpy).toHaveBeenCalledWith(
    "sysctl",
    SWAPUSAGE_QUERY,
    SWAPUSAGE_BOUNDS,
    controller.signal,
  );
});
