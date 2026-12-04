import { it, expect, vi, type Mock } from "vitest";
import {
  AMD_IDS_CACHE_TTL_MS,
  AMD_IDS_PATHS,
  DRM_CLASS_DIR,
  LSPCI_BOUNDS,
  LSPCI_CACHE_TTL_MS,
  LSPCI_QUERY,
  matchAmdIdsName,
  parseAmdIds,
  parseLspciSlotName,
  parseLspciVmm,
  parseUevent,
  probeAmdDrm,
  resetAmdIdsNameCache,
  resetLspciNameCache,
  trimCosmeticAmdName,
  type DrmSysfs,
} from "../src/gpu/linux.ts";
import type { ExecFileImpl, ExecOutcome } from "../src/exec.ts";

const UEVENT = {
  evdi: "DRIVER=evdi\n",
  amdgpu: "DRIVER=amdgpu\nPCI_ID=1002:1586\nPCI_SLOT_NAME=0000:64:00.0\n",
};

interface Fixture {
  readonly entries: string[];
  readonly links: Record<string, string>;
  readonly files: Record<string, string>;
}

function fakeSysfs(fixture: Fixture): DrmSysfs {
  return {
    readdir: vi.fn(async (dir) => {
      if (dir !== DRM_CLASS_DIR) throw new Error(`unexpected dir ${dir}`);
      return [...fixture.entries];
    }),
    realPath: vi.fn(async (path) => {
      const name = path.split("/").pop();
      const target = name === undefined ? undefined : fixture.links[name];
      if (target === undefined) throw new Error(`no link for ${path}`);
      return target;
    }),
    readFile: vi.fn(async (path) => {
      const content = fixture.files[path];
      if (content === undefined) throw new Error(`no file ${path}`);
      return content;
    }),
  };
}

const card1Path = `${DRM_CLASS_DIR}/card1`;
const card1Device = "/sys/devices/pci0000:00/0000:64:00.0/drm/card1";

it("probeAmdDrm: an amdgpu card with a valid gpu_busy_percent yields an activity reading", async () => {
  const sysfs = fakeSysfs({
    entries: ["card0", "card1"],
    links: {
      card0: "/sys/devices/platform/evdi.0/drm/card0",
      card1: card1Device,
    },
    files: {
      [`${DRM_CLASS_DIR}/card0/device/uevent`]: UEVENT.evdi,
      [`${card1Path}/device/uevent`]: UEVENT.amdgpu,
      [`${card1Path}/device/gpu_busy_percent`]: "91\n",
    },
  });
  const readings = await probeAmdDrm(sysfs);
  // Without an exec seam there is no lspci lookup, so the reading stays
  // nameless: the uevent's PCI_SLOT_NAME is a PCI address, never a name;
  // identity is the resolved real device path (the id).
  expect(readings).toEqual([
    {
      id: `amdgpu:${card1Device}`,
      activityPercent: 91,
    },
  ]);
  // Dedicated VRAM is never reported from amdgpu sysfs counters (APU GTT case).
  expect(readings[0].memory).toBeUndefined();
});

it("probeAmdDrm: evdi cards and non-card entries are ignored", async () => {
  const sysfs = fakeSysfs({
    entries: ["card0", "card0-DVI-I-1", "renderD128", "version"],
    links: { card0: "/sys/devices/platform/evdi.0/drm/card0" },
    files: { [`${DRM_CLASS_DIR}/card0/device/uevent`]: UEVENT.evdi },
  });
  expect(await probeAmdDrm(sysfs)).toEqual([]);
});

it("probeAmdDrm: distinct physical cards are deduplicated by real device path", async () => {
  const sysfs = fakeSysfs({
    entries: ["card1", "card5"],
    links: { card1: card1Device, card5: card1Device },
    files: {
      [`${card1Path}/device/uevent`]: UEVENT.amdgpu,
      [`${DRM_CLASS_DIR}/card5/device/uevent`]: UEVENT.amdgpu,
      [`${card1Path}/device/gpu_busy_percent`]: "10\n",
      [`${DRM_CLASS_DIR}/card5/device/gpu_busy_percent`]: "20\n",
    },
  });
  const readings = await probeAmdDrm(sysfs);
  expect(readings).toHaveLength(1);
  expect(readings[0].activityPercent).toBe(10); // first entry wins
});

it("probeAmdDrm: no useful reading (missing/invalid busy) → omitted, never fabricated", async () => {
  const base = {
    links: { card1: card1Device },
    files: { [`${card1Path}/device/uevent`]: UEVENT.amdgpu },
  };
  const missing = fakeSysfs({ ...base, entries: ["card1"] });
  expect(await probeAmdDrm(missing)).toEqual([]);

  // An empty counter file must not fabricate a valid-looking zero:
  // `Number("")` is 0, so emptiness is rejected before parsing.
  const empty = fakeSysfs({
    ...base,
    entries: ["card1"],
    files: { ...base.files, [`${card1Path}/device/gpu_busy_percent`]: "" },
  });
  expect(await probeAmdDrm(empty)).toEqual([]);

  const blank = fakeSysfs({
    ...base,
    entries: ["card1"],
    files: { ...base.files, [`${card1Path}/device/gpu_busy_percent`]: "  \n" },
  });
  expect(await probeAmdDrm(blank)).toEqual([]);

  const invalid = fakeSysfs({
    ...base,
    entries: ["card1"],
    files: { ...base.files, [`${card1Path}/device/gpu_busy_percent`]: "not-a-number\n" },
  });
  expect(await probeAmdDrm(invalid)).toEqual([]);

  const outOfRange = fakeSysfs({
    ...base,
    entries: ["card1"],
    files: { ...base.files, [`${card1Path}/device/gpu_busy_percent`]: "150\n" },
  });
  expect(await probeAmdDrm(outOfRange)).toEqual([]);
});

it("probeAmdDrm: an unreadable sysfs degrades to []", async () => {
  const sysfs: DrmSysfs = {
    readdir: vi.fn(async () => {
      throw new Error("EACCES");
    }),
    realPath: vi.fn(async () => {
      throw new Error("EACCES");
    }),
    readFile: vi.fn(async () => {
      throw new Error("EACCES");
    }),
  };
  expect(await probeAmdDrm(sysfs)).toEqual([]);
});

it("parseUevent: extracts driver and PCI slot name", () => {
  expect(parseUevent("DRIVER=amdgpu\nPCI_ID=1002:1586\nPCI_SLOT_NAME=0000:64:00.0\n")).toEqual({
    driver: "amdgpu",
    pciSlotName: "0000:64:00.0",
  });
  expect(parseUevent("DRIVER=evdi\n")).toEqual({ driver: "evdi" });
  expect(parseUevent("garbage")).toEqual({});
});

// ---------------------------------------------------------------------------
// lspci name enrichment (bounded, optional, never suppresses activity)
// ---------------------------------------------------------------------------

/** The real name this workspace's `lspci -D -vmm -s 0000:64:00.0` returns. */
const STRIX_NAME = "Strix Halo [Radeon Graphics / Radeon 8050S Graphics / Radeon 8060S Graphics]";
const NAVI_NAME = "Navi 31 [Radeon RX 7900 XTX]";
const NAVI2_NAME = "Navi 32 [Radeon RX 7900 XT]";

/** Build a `lspci -vmm` record in the real machine format (`Key:<tab>Value`). */
function lspciOutput(slot: string, device: string): string {
  return [
    `Slot:\t${slot}`,
    "Class:\tDisplay controller",
    "Vendor:\tAdvanced Micro Devices, Inc. [AMD/ATI]",
    `Device:\t${device}`,
    "SVendor:\tASUSTeK Computer Inc.",
    "Rev:\tc3",
    "",
  ].join("\n");
}

/** sysfs fixture for one amdgpu card on the given PCI slot. */
function amdCardFixture(slotName: string, busy = "91\n"): Fixture {
  return {
    entries: ["card1"],
    links: { card1: card1Device },
    files: {
      [`${card1Path}/device/uevent`]: `DRIVER=amdgpu\nPCI_ID=1002:1586\nPCI_SLOT_NAME=${slotName}\n`,
      [`${card1Path}/device/gpu_busy_percent`]: busy,
    },
  };
}

/** Fake execFile serving `lspci -D -vmm -s <slot>` from a slot→output map. */
function lspciFake(
  outcomes: Record<string, string | { ok: false; reason: "spawn-error" }>,
): ExecFileImpl {
  return vi.fn(async (file: string, args: readonly string[]): Promise<ExecOutcome> => {
    if (file !== "lspci") return { ok: false, reason: "spawn-error" };
    const slot = args[3] ?? "";
    const outcome = outcomes[slot];
    if (outcome === undefined) return { ok: false, reason: "nonzero" };
    if (typeof outcome === "object") return outcome;
    return { ok: true, stdout: outcome };
  });
}

it("parseLspciVmm: records split on blank lines, first colon separates key and value", () => {
  const records = parseLspciVmm(
    [
      "Slot:\t0000:64:00.0",
      "Device:\tStrix Halo [Radeon Graphics]",
      "",
      "Slot:\t0000:65:00.0",
      "Device:\tNavi 31",
      // No trailing blank line: the last record still parses.
    ].join("\n"),
  );
  expect(records).toEqual([
    { Slot: "0000:64:00.0", Device: "Strix Halo [Radeon Graphics]" },
    { Slot: "0000:65:00.0", Device: "Navi 31" },
  ]);
  // Lines without a colon (and a leading colon) are ignored defensively.
  expect(parseLspciVmm("garbage line\n:nokey\nSlot:\tx")).toEqual([{ Slot: "x" }]);
  expect(parseLspciVmm("")).toEqual([]);
});

it("parseLspciSlotName: known name, slot mismatch, ambiguity, and placeholder rejection", () => {
  // Concrete single name: kept.
  expect(parseLspciSlotName(lspciOutput("0000:64:00.0", NAVI_NAME), "0000:64:00.0")).toBe(
    NAVI_NAME,
  );
  // Case-insensitive slot match.
  expect(parseLspciSlotName(lspciOutput("0000:64:00.0", NAVI2_NAME), "0000:64:00.0")).toBe(
    NAVI2_NAME,
  );
  // Slash-separated variant lists (several SKUs in one record) are ambiguous:
  // rejected — picking one variant would be a guess.
  expect(
    parseLspciSlotName(lspciOutput("0000:64:00.0", STRIX_NAME), "0000:64:00.0"),
  ).toBeUndefined();
  // The result must carry the exact requested slot: no matching another card.
  expect(
    parseLspciSlotName(lspciOutput("0000:65:00.0", NAVI_NAME), "0000:64:00.0"),
  ).toBeUndefined();
  // No record at all: no name.
  expect(parseLspciSlotName("", "0000:64:00.0")).toBeUndefined();
  // Ambiguous duplicate records for the same slot: no name.
  const duplicated =
    lspciOutput("0000:64:00.0", NAVI_NAME) + "\n" + lspciOutput("0000:64:00.0", STRIX_NAME);
  expect(parseLspciSlotName(duplicated, "0000:64:00.0")).toBeUndefined();
  // Purely ID/placeholder and unknown Device values are rejected.
  for (const bogus of ["Device 1586", "Device 1002:1586", "Device", "unknown", "UNKNOWN", ""]) {
    expect(
      parseLspciSlotName(lspciOutput("0000:64:00.0", bogus), "0000:64:00.0"),
      bogus,
    ).toBeUndefined();
  }
  // Missing Device key: no name (activity is unaffected).
  const noDevice = "Slot:\t0000:64:00.0\nClass:\tDisplay controller\n";
  expect(parseLspciSlotName(noDevice, "0000:64:00.0")).toBeUndefined();
});

it("probeAmdDrm: a validated slot enriches the reading via bounded lspci (name + activity + id intact)", async () => {
  const sysfs = fakeSysfs(amdCardFixture("0000:64:00.0"));
  const execFile = lspciFake({ "0000:64:00.0": lspciOutput("0000:64:00.0", NAVI_NAME) });
  const readings = await probeAmdDrm(sysfs, { execFile, nameCache: new Map() });
  expect(readings).toEqual([
    {
      id: `amdgpu:${card1Device}`, // identity never changes with the name
      activityPercent: 91, // activity preserved
      name: NAVI_NAME,
    },
  ]);
  // One bounded, fixed no-shell request: lspci -D -vmm -s <slot> with the
  // exported bounds (~1 s timeout, small maxBuffer).
  expect(LSPCI_QUERY("0000:64:00.0")).toEqual(["-D", "-vmm", "-s", "0000:64:00.0"]);
  expect(execFile).toHaveBeenCalledTimes(1);
  expect(execFile).toHaveBeenCalledWith(
    "lspci",
    LSPCI_QUERY("0000:64:00.0"),
    LSPCI_BOUNDS,
    undefined,
  );
  expect(LSPCI_BOUNDS.timeoutMs).toBeGreaterThan(0);
  expect(LSPCI_BOUNDS.timeoutMs).toBeLessThanOrEqual(2000);
  expect(LSPCI_BOUNDS.maxBuffer).toBeLessThanOrEqual(256 * 1024);
});

it("probeAmdDrm: a failed lspci lookup keeps the reading (activity intact, never nameless-suppressed)", async () => {
  const sysfs = fakeSysfs(amdCardFixture("0000:64:00.0"));

  // lspci missing (spawn-error): the reading survives without a name.
  const missing = lspciFake({});
  const readings = await probeAmdDrm(sysfs, { execFile: missing, nameCache: new Map() });
  expect(readings).toEqual([{ id: `amdgpu:${card1Device}`, activityPercent: 91 }]);
  expect(readings[0].name).toBeUndefined();
  expect(missing).toHaveBeenCalledTimes(1);

  // Malformed output: same — activity preserved, no guessed name.
  const malformed = lspciFake({ "0000:64:00.0": "total garbage\nno records here\n" });
  const again = await probeAmdDrm(sysfs, { execFile: malformed, nameCache: new Map() });
  expect(again).toEqual([{ id: `amdgpu:${card1Device}`, activityPercent: 91 }]);

  // A nameless but valid lookup result is not cached as a permanent block:
  // the negative result expires with the TTL (checked below).
});

it("probeAmdDrm: an unvalidated slot never reaches a subprocess", async () => {
  for (const slot of ["0:64:00.0", "64:00.0", "0000:64:00", "garbage", ""]) {
    const sysfs = fakeSysfs(amdCardFixture(slot));
    const execFile = lspciFake({ "0000:64:00.0": lspciOutput("0000:64:00.0", STRIX_NAME) });
    const readings = await probeAmdDrm(sysfs, { execFile, nameCache: new Map() });
    expect(readings, slot).toEqual([{ id: `amdgpu:${card1Device}`, activityPercent: 91 }]);
    expect(execFile, slot).not.toHaveBeenCalled();
  }
  // No PCI_SLOT_NAME in the uevent at all: no lookup.
  const sysfs = fakeSysfs({
    entries: ["card1"],
    links: { card1: card1Device },
    files: {
      [`${card1Path}/device/uevent`]: "DRIVER=amdgpu\n",
      [`${card1Path}/device/gpu_busy_percent`]: "91\n",
    },
  });
  const execFile = lspciFake({});
  expect(await probeAmdDrm(sysfs, { execFile, nameCache: new Map() })).toEqual([
    { id: `amdgpu:${card1Device}`, activityPercent: 91 },
  ]);
  expect(execFile).not.toHaveBeenCalled();
});

it("probeAmdDrm: the short-TTL cache suppresses repeat lookups per slot (incl. negative results)", async () => {
  const sysfs = fakeSysfs(amdCardFixture("0000:64:00.0"));
  const execFile = lspciFake({ "0000:64:00.0": lspciOutput("0000:64:00.0", NAVI_NAME) });
  const cache = new Map<string, { name: string | undefined; expiresAt: number }>();
  let clock = 1_000;
  const options = { execFile, nameCache: cache, now: () => clock };

  const first = await probeAmdDrm(sysfs, options);
  expect(first[0].name).toBe(NAVI_NAME);
  expect(execFile).toHaveBeenCalledTimes(1);

  // Within the TTL: no second subprocess, the cached name is reused.
  clock += LSPCI_CACHE_TTL_MS - 1;
  const second = await probeAmdDrm(sysfs, options);
  expect(second[0].name).toBe(NAVI_NAME);
  expect(execFile).toHaveBeenCalledTimes(1);

  // Past the TTL: the slot is looked up again (bounded staleness).
  clock += 2;
  const third = await probeAmdDrm(sysfs, options);
  expect(third[0].name).toBe(NAVI_NAME);
  expect(execFile).toHaveBeenCalledTimes(2);

  // Negative results are cached too (an unavailable lspci is not re-probed
  // every GPU poll) — with a fresh cache and a failing lookup.
  const failing = lspciFake({});
  const failCache = new Map<string, { name: string | undefined; expiresAt: number }>();
  await probeAmdDrm(sysfs, { execFile: failing, nameCache: failCache, now: () => clock });
  await probeAmdDrm(sysfs, { execFile: failing, nameCache: failCache, now: () => clock });
  expect(failing).toHaveBeenCalledTimes(1);
});

it("probeAmdDrm: an aborted lookup is skipped and not cached (a restart still names the card)", async () => {
  const sysfs = fakeSysfs(amdCardFixture("0000:64:00.0"));
  const execFile = lspciFake({ "0000:64:00.0": lspciOutput("0000:64:00.0", NAVI_NAME) });
  const cache = new Map<string, { name: string | undefined; expiresAt: number }>();

  const controller = new AbortController();
  controller.abort();
  const aborted = await probeAmdDrm(sysfs, {
    execFile,
    signal: controller.signal,
    nameCache: cache,
  });
  expect(aborted[0].name).toBeUndefined();
  expect(execFile).not.toHaveBeenCalled();
  expect(cache.size).toBe(0); // nothing cached on abort

  // A live re-probe on the same cache does the lookup.
  const live = await probeAmdDrm(sysfs, { execFile, nameCache: cache });
  expect(live[0].name).toBe(NAVI_NAME);
  expect(execFile).toHaveBeenCalledTimes(1);
});

it("probeAmdDrm: two cards get one bounded lookup each, matched by Slot (never by order)", async () => {
  const card2Device = "/sys/devices/pci0000:00/0000:65:00.0/drm/card2";
  const sysfs = fakeSysfs({
    entries: ["card1", "card2"],
    links: { card1: card1Device, card2: card2Device },
    files: {
      [`${card1Path}/device/uevent`]: "DRIVER=amdgpu\nPCI_SLOT_NAME=0000:64:00.0\n",
      [`${DRM_CLASS_DIR}/card2/device/uevent`]: "DRIVER=amdgpu\nPCI_SLOT_NAME=0000:65:00.0\n",
      [`${card1Path}/device/gpu_busy_percent`]: "91\n",
      [`${DRM_CLASS_DIR}/card2/device/gpu_busy_percent`]: "33\n",
    },
  });
  // Output lists the SECOND card's record first: names must follow the
  // Slot tag, not the enumeration order.
  const execFile = vi.fn(async (file: string, args: readonly string[]): Promise<ExecOutcome> => {
    if (file !== "lspci") return { ok: false, reason: "spawn-error" };
    const slot = args[3] ?? "";
    if (slot === "0000:64:00.0")
      return { ok: true, stdout: lspciOutput("0000:64:00.0", NAVI2_NAME) };
    if (slot === "0000:65:00.0")
      return { ok: true, stdout: lspciOutput("0000:65:00.0", NAVI_NAME) };
    return { ok: false, reason: "nonzero" };
  });
  const readings = await probeAmdDrm(sysfs, { execFile, nameCache: new Map() });
  expect(readings).toEqual([
    { id: `amdgpu:${card1Device}`, activityPercent: 91, name: NAVI2_NAME },
    { id: `amdgpu:${card2Device}`, activityPercent: 33, name: NAVI_NAME },
  ]);
  expect(execFile).toHaveBeenCalledTimes(2);
});

it("probeAmdDrm: the default module cache deduplicates lookups across passes (reset seam)", async () => {
  resetLspciNameCache();
  // A slot unused by the other tests, so the module cache cannot leak in.
  const sysfs = fakeSysfs(amdCardFixture("0000:63:00.0"));
  const execFile = lspciFake({ "0000:63:00.0": lspciOutput("0000:63:00.0", NAVI_NAME) });
  const first = await probeAmdDrm(sysfs, { execFile });
  expect(first[0].name).toBe(NAVI_NAME);
  const second = await probeAmdDrm(sysfs, { execFile });
  expect(second[0].name).toBe(NAVI_NAME);
  expect(execFile).toHaveBeenCalledTimes(1); // default cache suppressed the repeat
  resetLspciNameCache();
});

// ---------------------------------------------------------------------------
// libdrm AMD ID registry: exact official product names (no subprocess)
// ---------------------------------------------------------------------------

/** The real registry rows of the verification workspace (device 1586). */
const STRIX_REGISTRY = [
  "# List of AMDGPU IDs",
  "#",
  "# Syntax:",
  "# device_id,\trevision_id,\tproduct_name        <-- single tab after comma",
  "",
  "1.0.0",
  "1586,\tC1,\tAMD Radeon 8060S Graphics",
  "1586,\tC2,\tAMD Radeon 8050S Graphics",
  "1586,\tC3,\tAMD Radeon 8060S Graphics",
].join("\n");

/** The real sysfs fingerprint of the verification workspace's card. */
const FULL_AMD_IDS = { vendor: "0x1002\n", device: "0x1586\n", revision: "0xc3\n" };

/** sysfs fixture for one amdgpu card WITH (part of) a PCI fingerprint. */
function fingerprintFixture(
  slotName: string,
  ids: { vendor?: string; device?: string; revision?: string },
  busy = "91\n",
): Fixture {
  const files: Record<string, string> = {
    [`${card1Path}/device/uevent`]: `DRIVER=amdgpu\nPCI_ID=1002:1586\nPCI_SLOT_NAME=${slotName}\n`,
    [`${card1Path}/device/gpu_busy_percent`]: busy,
  };
  if (ids.vendor !== undefined) files[`${card1Path}/device/vendor`] = ids.vendor;
  if (ids.device !== undefined) files[`${card1Path}/device/device`] = ids.device;
  if (ids.revision !== undefined) files[`${card1Path}/device/revision`] = ids.revision;
  return { entries: ["card1"], links: { card1: card1Device }, files };
}

/** A fingerprint fixture whose files also carry the registry at `path`. */
function registryFixture(
  ids: { vendor?: string; device?: string; revision?: string },
  registry: string,
  path: string = AMD_IDS_PATHS[0],
  slotName = "0000:64:00.0",
): Fixture {
  const base = fingerprintFixture(slotName, ids);
  return { ...base, files: { ...base.files, [path]: registry } };
}

/** How many times the fake sysfs read the given path. */
function countReads(sysfs: DrmSysfs, path: string): number {
  const calls = (sysfs.readFile as Mock<(path: string) => Promise<string>>).mock.calls;
  return calls.filter(([readPath]) => readPath === path).length;
}

it("parseAmdIds: well-formed rows parse; comments, blanks, and malformed rows are skipped", () => {
  // Hex ids are normalized to bare lowercase; the real file's header,
  // blank lines, and version line never produce entries.
  expect(parseAmdIds(STRIX_REGISTRY)).toEqual([
    { device: "1586", revision: "c1", name: "AMD Radeon 8060S Graphics" },
    { device: "1586", revision: "c2", name: "AMD Radeon 8050S Graphics" },
    { device: "1586", revision: "c3", name: "AMD Radeon 8060S Graphics" },
  ]);
  // Malformed rows (wrong separators, non-hex ids, empty names) never match.
  expect(
    parseAmdIds(
      [
        "1586 C3 AMD Radeon 8060S Graphics", // no comma/tab structure
        "zzzz,\tC3,\tSome Card", // non-hex device id
        "1586,\tC3,", // no name column
        "1586,\tC3,\t   ", // whitespace-only name
      ].join("\n"),
    ),
  ).toEqual([]);
});

it("matchAmdIdsName: exact device + revision match, case-insensitive, cosmetically trimmed", () => {
  // The real workspace case: revision C3 IS the 8060S and C2 IS the 8050S —
  // the variant is never inferred from the device id or the name's first token.
  expect(matchAmdIdsName(STRIX_REGISTRY, "0x1586", "0xc3")).toBe("Radeon 8060S");
  expect(matchAmdIdsName(STRIX_REGISTRY, "0x1586", "0XC3")).toBe("Radeon 8060S");
  expect(matchAmdIdsName(STRIX_REGISTRY, "1586", "c2")).toBe("Radeon 8050S");
  // Bare hex input works too.
  expect(matchAmdIdsName(STRIX_REGISTRY, "1586", "c1")).toBe("Radeon 8060S");
  // No match or malformed input: undefined (never a near-match guess).
  expect(matchAmdIdsName(STRIX_REGISTRY, "0x1586", "0xff")).toBeUndefined();
  expect(matchAmdIdsName(STRIX_REGISTRY, "garbage", "c3")).toBeUndefined();
  expect(matchAmdIdsName("", "1586", "c3")).toBeUndefined();
});

it("matchAmdIdsName: identical duplicates collapse; conflicting names decline", () => {
  const duplicated =
    "1586,\tC3,\tAMD Radeon 8060S Graphics\n1586,\tC3,\tAMD Radeon 8060S Graphics\n";
  expect(matchAmdIdsName(duplicated, "1586", "c3")).toBe("Radeon 8060S");
  const conflicting =
    "1586,\tC3,\tAMD Radeon 8060S Graphics\n1586,\tC3,\tAMD Radeon 8050S Graphics\n";
  expect(matchAmdIdsName(conflicting, "1586", "c3")).toBeUndefined();
});

it("trimCosmeticAmdName: only the exact generic AMD wrapper is trimmed", () => {
  expect(trimCosmeticAmdName("AMD Radeon 8060S Graphics")).toBe("Radeon 8060S");
  // Non-Radeon AMD families pass through untouched (no SKU rewording).
  expect(trimCosmeticAmdName("AMD FirePro S10000 Graphics")).toBe("AMD FirePro S10000 Graphics");
  // Partial wrappers and other vendors pass through untouched.
  expect(trimCosmeticAmdName("AMD Radeon RX 7900 XTX")).toBe("AMD Radeon RX 7900 XTX");
  expect(trimCosmeticAmdName("Radeon 8060S")).toBe("Radeon 8060S");
  expect(trimCosmeticAmdName("Navi 31 [Radeon RX 7900 XTX]")).toBe("Navi 31 [Radeon RX 7900 XTX]");
});

it("probeAmdDrm: the exact libdrm registry name wins without any subprocess", async () => {
  const sysfs = fakeSysfs(registryFixture(FULL_AMD_IDS, STRIX_REGISTRY));
  const execFile = lspciFake({}); // must never be consulted
  const readings = await probeAmdDrm(sysfs, { execFile, amdIdsCache: new Map() });
  expect(readings).toEqual([
    { id: `amdgpu:${card1Device}`, activityPercent: 91, name: "Radeon 8060S" },
  ]);
  expect(execFile).not.toHaveBeenCalled(); // the registry path is subprocess-free
});

it("probeAmdDrm: the exact revision decides — c3 is the 8060S, c2 the 8050S", async () => {
  const sysfs = fakeSysfs(registryFixture({ ...FULL_AMD_IDS, revision: "0xc2\n" }, STRIX_REGISTRY));
  const readings = await probeAmdDrm(sysfs, { amdIdsCache: new Map() });
  expect(readings[0].name).toBe("Radeon 8050S"); // NOT the 8060S of revision c3
});

it("probeAmdDrm: registry ambiguity declines and falls back to a concrete lspci name", async () => {
  const conflicting =
    "1586,\tC3,\tAMD Radeon 8060S Graphics\n1586,\tC3,\tAMD Radeon 8050S Graphics\n";
  const sysfs = fakeSysfs(registryFixture(FULL_AMD_IDS, conflicting));
  const execFile = lspciFake({ "0000:64:00.0": lspciOutput("0000:64:00.0", NAVI_NAME) });
  const readings = await probeAmdDrm(sysfs, {
    execFile,
    amdIdsCache: new Map(),
    nameCache: new Map(),
  });
  expect(readings[0].name).toBe(NAVI_NAME); // the lspci fallback named the card
  expect(execFile).toHaveBeenCalledTimes(1);
});

it("probeAmdDrm: registry ambiguity without an lspci seam stays nameless (activity intact)", async () => {
  const conflicting =
    "1586,\tC3,\tAMD Radeon 8060S Graphics\n1586,\tC3,\tAMD Radeon 8050S Graphics\n";
  const sysfs = fakeSysfs(registryFixture(FULL_AMD_IDS, conflicting));
  const readings = await probeAmdDrm(sysfs, { amdIdsCache: new Map() });
  expect(readings).toEqual([{ id: `amdgpu:${card1Device}`, activityPercent: 91 }]);
});

it("probeAmdDrm: no registry match falls back to lspci; slash lists are rejected there too", async () => {
  // Registry present but without a row for this device/revision.
  const sysfs = fakeSysfs(registryFixture(FULL_AMD_IDS, "1234,\tC1,\tSome Other Card\n"));
  const execFile = lspciFake({ "0000:64:00.0": lspciOutput("0000:64:00.0", STRIX_NAME) });
  const readings = await probeAmdDrm(sysfs, {
    execFile,
    amdIdsCache: new Map(),
    nameCache: new Map(),
  });
  // The lspci value is a slash-separated variant list: ambiguous, rejected —
  // the reading survives nameless rather than guessing a variant.
  expect(readings).toEqual([{ id: `amdgpu:${card1Device}`, activityPercent: 91 }]);
  expect(execFile).toHaveBeenCalledTimes(1); // the fallback ran; the guess did not
});

it("probeAmdDrm: the registry applies only to vendor 0x1002 cards with a full fingerprint", async () => {
  // Non-AMD vendor: the registry never applies (not even read); lspci names.
  const nvidia = fakeSysfs(
    registryFixture({ vendor: "0x10de\n", device: "0x1586\n", revision: "0xc3\n" }, STRIX_REGISTRY),
  );
  const execFile = lspciFake({ "0000:64:00.0": lspciOutput("0000:64:00.0", NAVI_NAME) });
  const readings = await probeAmdDrm(nvidia, {
    execFile,
    amdIdsCache: new Map(),
    nameCache: new Map(),
  });
  expect(readings[0].name).toBe(NAVI_NAME);
  expect(countReads(nvidia, AMD_IDS_PATHS[0])).toBe(0);

  // Missing fingerprint files: the registry cannot apply; reading survives.
  const partial = fakeSysfs(registryFixture({ vendor: "0x1002\n" }, STRIX_REGISTRY));
  const readings2 = await probeAmdDrm(partial, { amdIdsCache: new Map() });
  expect(readings2).toEqual([{ id: `amdgpu:${card1Device}`, activityPercent: 91 }]);
  expect(countReads(partial, AMD_IDS_PATHS[0])).toBe(0);
});

it("probeAmdDrm: the registry locations are tried in order; the first match wins", async () => {
  // Only the secondary location exists.
  const sysfs = fakeSysfs(registryFixture(FULL_AMD_IDS, STRIX_REGISTRY, AMD_IDS_PATHS[1]));
  const readings = await probeAmdDrm(sysfs, { amdIdsCache: new Map() });
  expect(readings[0].name).toBe("Radeon 8060S");
  expect(countReads(sysfs, AMD_IDS_PATHS[0])).toBe(1); // tried, no file there
  expect(countReads(sysfs, AMD_IDS_PATHS[1])).toBe(1);
});

it("probeAmdDrm: the libdrm cache suppresses repeat registry reads within the TTL", async () => {
  const sysfs = fakeSysfs(registryFixture(FULL_AMD_IDS, STRIX_REGISTRY));
  const cache = new Map<string, { name: string | undefined; expiresAt: number }>();
  let clock = 1_000;
  const options = { amdIdsCache: cache, now: () => clock };

  const first = await probeAmdDrm(sysfs, options);
  expect(first[0].name).toBe("Radeon 8060S");
  expect(countReads(sysfs, AMD_IDS_PATHS[0])).toBe(1);

  // Within the TTL: the cached name is reused, the registry is not re-read.
  clock += AMD_IDS_CACHE_TTL_MS - 1;
  const second = await probeAmdDrm(sysfs, options);
  expect(second[0].name).toBe("Radeon 8060S");
  expect(countReads(sysfs, AMD_IDS_PATHS[0])).toBe(1);

  // Past the TTL: the registry is consulted again (bounded staleness).
  clock += 2;
  const third = await probeAmdDrm(sysfs, options);
  expect(third[0].name).toBe("Radeon 8060S");
  expect(countReads(sysfs, AMD_IDS_PATHS[0])).toBe(2);

  // Negative results (no matching row) are cached too.
  const unknown = fakeSysfs(
    registryFixture({ ...FULL_AMD_IDS, revision: "0xff\n" }, STRIX_REGISTRY),
  );
  await probeAmdDrm(unknown, { ...options, now: () => clock });
  await probeAmdDrm(unknown, { ...options, now: () => clock });
  expect(countReads(unknown, AMD_IDS_PATHS[0])).toBe(1);
});

it("probeAmdDrm: an aborted libdrm lookup is skipped and not cached (a restart still names the card)", async () => {
  const sysfs = fakeSysfs(registryFixture(FULL_AMD_IDS, STRIX_REGISTRY));
  const cache = new Map<string, { name: string | undefined; expiresAt: number }>();

  const controller = new AbortController();
  controller.abort();
  const aborted = await probeAmdDrm(sysfs, { signal: controller.signal, amdIdsCache: cache });
  expect(aborted[0].name).toBeUndefined();
  expect(countReads(sysfs, AMD_IDS_PATHS[0])).toBe(0); // not attempted
  expect(cache.size).toBe(0); // nothing cached on abort

  // A live re-probe on the same cache names the card.
  const live = await probeAmdDrm(sysfs, { amdIdsCache: cache });
  expect(live[0].name).toBe("Radeon 8060S");
  expect(countReads(sysfs, AMD_IDS_PATHS[0])).toBe(1);
});

it("probeAmdDrm: the default module cache deduplicates registry lookups (reset seam)", async () => {
  resetAmdIdsNameCache();
  // A slot unused by the other tests, so the module cache cannot leak in.
  const sysfs = fakeSysfs(
    registryFixture(FULL_AMD_IDS, STRIX_REGISTRY, AMD_IDS_PATHS[0], "0000:62:00.0"),
  );
  const first = await probeAmdDrm(sysfs);
  expect(first[0].name).toBe("Radeon 8060S");
  const second = await probeAmdDrm(sysfs);
  expect(second[0].name).toBe("Radeon 8060S");
  expect(countReads(sysfs, AMD_IDS_PATHS[0])).toBe(1); // default cache suppressed the repeat
  resetAmdIdsNameCache();
});
