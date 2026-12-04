import { it, expect, vi } from "vitest";
import {
  combineWindowsGpus,
  groupWddmRows,
  isSingleNvidiaAdapter,
  parseGpuEngineJson,
  parseVideoControllers,
  probeWindowsGpus,
  singleAdapterName,
  VIDEO_CONTROLLER_SCRIPT,
  WDDM_SCRIPT,
} from "../src/gpu/windows.ts";
import { parseNvidiaSmiCsv, type NvidiaReading } from "../src/gpu/nvidia.ts";
import type { ExecFileImpl, ExecOutcome } from "../src/exec.ts";
import type { GpuReading } from "../src/metrics.ts";

const LUID_A = { hi: "0x00000000", lo: "0x00006013" };

function engineName(
  pid: number,
  hi: string,
  lo: string,
  phys: number,
  eng: number,
  type: string,
): string {
  return `pid_${pid}_luid_${hi}_${lo}_phys_${phys}_eng_${eng}_engtype_${type}`;
}

function engineRows(pairs: Array<[string, number]>): string {
  return JSON.stringify(pairs.map(([name, util]) => ({ Name: name, UtilizationPercentage: util })));
}

it("parseGpuEngineJson: array, single object, and malformed rows", () => {
  const array = engineRows([
    [engineName(100, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 40],
    [engineName(200, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 70],
  ]);
  expect(parseGpuEngineJson(array)).toEqual([
    { luidHi: LUID_A.hi, luidLo: LUID_A.lo, phys: 0, eng: 0, engType: "3D", utilization: 40 },
    { luidHi: LUID_A.hi, luidLo: LUID_A.lo, phys: 0, eng: 0, engType: "3D", utilization: 70 },
  ]);

  const single = JSON.stringify({
    Name: engineName(1, "0x0", "0x1", 0, 0, "3D"),
    UtilizationPercentage: 55,
  });
  expect(parseGpuEngineJson(single)).toHaveLength(1);

  const mixed = JSON.stringify([
    { Name: engineName(1, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), UtilizationPercentage: 10 },
    { Name: "garbage-instance", UtilizationPercentage: 20 },
    { Name: engineName(2, LUID_A.hi, LUID_A.lo, 0, 1, "Copy"), UtilizationPercentage: "nope" },
    { UtilizationPercentage: 30 },
  ]);
  expect(parseGpuEngineJson(mixed)).toHaveLength(1);
  expect(parseGpuEngineJson("not json")).toEqual([]);
  expect(parseGpuEngineJson("")).toEqual([]);
});

it("parseGpuEngineJson: strict numeric validation (no fabricated zeros or ones)", () => {
  // `Number()` would fabricate 0 from null/blank and 1 from booleans; all of
  // those must be rejected as invalid samples.
  const cases: Array<[unknown, number | null]> = [
    [42, 42],
    [42.5, 42.5],
    ["42", 42],
    [null, null],
    [undefined, null], // key omitted from the JSON entirely
    [true, null],
    [false, null],
    ["", null],
    ["   ", null],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
  ];
  for (const [value, expected] of cases) {
    const json = JSON.stringify([
      { Name: engineName(1, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), UtilizationPercentage: value },
    ]);
    const rows = parseGpuEngineJson(json);
    if (expected === null) {
      expect(rows, JSON.stringify(value)).toEqual([]);
    } else {
      expect(
        rows.map((r) => r.utilization),
        JSON.stringify(value),
      ).toEqual([expected]);
    }
  }
});

it("groupWddmRows: sums per engine across processes capped at 100, then max busiest engine", () => {
  const rows = parseGpuEngineJson(
    engineRows([
      [engineName(100, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 40],
      [engineName(200, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 70], // eng_0 3D sum 110 → cap 100
      [engineName(100, LUID_A.hi, LUID_A.lo, 0, 1, "Copy"), 10],
    ]),
  );
  const [reading] = groupWddmRows(rows);
  expect(reading).toEqual({
    id: `wddm:luid:${LUID_A.hi}:${LUID_A.lo}:phys_0`,
    activityPercent: 100, // max(busiest) engine, NOT 110 and not a cross-engine sum
  });
});

it("groupWddmRows: two same-type engines (different indices) are never summed (no inflation)", () => {
  const rows = parseGpuEngineJson(
    engineRows([
      [engineName(100, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 40],
      [engineName(100, LUID_A.hi, LUID_A.lo, 0, 1, "3D"), 40], // eng_1: a DIFFERENT engine
    ]),
  );
  const [reading] = groupWddmRows(rows);
  expect(reading).toEqual({
    id: `wddm:luid:${LUID_A.hi}:${LUID_A.lo}:phys_0`,
    activityPercent: 40, // max(40, 40) — NOT 80
  });
});

it("groupWddmRows: the same engine index across processes is summed (capped at 100)", () => {
  const rows = parseGpuEngineJson(
    engineRows([
      [engineName(100, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 40],
      [engineName(200, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 30],
      [engineName(300, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 40], // 40+30+40 = 110 → cap 100
    ]),
  );
  const [reading] = groupWddmRows(rows);
  expect(reading?.activityPercent).toBe(100);
});

it("groupWddmRows: distinct physical devices (LUID/phys) stay separate and ordered", () => {
  const rows = parseGpuEngineJson(
    engineRows([
      [engineName(1, LUID_A.hi, LUID_A.lo, 1, 0, "3D"), 30],
      [engineName(1, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 60],
    ]),
  );
  const readings = groupWddmRows(rows);
  expect(readings.map((r) => r.id)).toEqual([
    `wddm:luid:${LUID_A.hi}:${LUID_A.lo}:phys_1`,
    `wddm:luid:${LUID_A.hi}:${LUID_A.lo}:phys_0`,
  ]);
});

it("groupWddmRows: invalid samples never fabricate a reading", () => {
  expect(groupWddmRows([])).toEqual([]);
});

const nvidiaReading: NvidiaReading = {
  id: "nvidia:GPU-uuid-1",
  name: "NVIDIA GeForce RTX 4060",
  activityPercent: 55,
  memory: { usedBytes: 2 * 1024 ** 3, totalBytes: 8 * 1024 ** 3 },
  pciBusId: "0000:01:00.0",
};

function wddmReading(activity?: number): GpuReading {
  const id = `wddm:luid:${LUID_A.hi}:${LUID_A.lo}:phys_0`;
  return activity === undefined ? { id } : { id, activityPercent: activity };
}

const singleNvidiaAdapter = JSON.stringify([
  {
    Name: "NVIDIA GeForce RTX 4060",
    PNPDeviceID: "PCI\\VEN_10DE&DEV_2880&SUBSYS_114210DE&REV_A1\\3&11583659&0&00E8",
  },
]);
const twoAdapters = JSON.stringify([
  { Name: "NVIDIA GeForce RTX 4060", PNPDeviceID: "PCI\\VEN_10DE&DEV_2880" },
  { Name: "AMD Radeon RX 7800", PNPDeviceID: "PCI\\VEN_1002&DEV_744C" },
]);
const singleAmdAdapter = JSON.stringify([
  { Name: "AMD Radeon Graphics", PNPDeviceID: "PCI\\VEN_1002&DEV_1586&SUBSYS_12341043" },
]);

function powershellFake(
  responses: Record<string, string | { ok: false; reason: "timeout" }>,
): ExecFileImpl {
  return vi.fn(async (file: string, args: readonly string[]): Promise<ExecOutcome> => {
    if (file !== "powershell.exe") return { ok: false, reason: "spawn-error" };
    const command = args[3] ?? "";
    const response = command.includes(WDDM_SCRIPT)
      ? responses["wddm"]
      : command.includes(VIDEO_CONTROLLER_SCRIPT)
        ? responses["video"]
        : undefined;
    if (response === undefined) return { ok: false, reason: "nonzero" };
    if (typeof response === "object") return response;
    return { ok: true, stdout: response };
  });
}

/** Count the video-controller (CIM) commands a fake execFile received. */
function countVideoCalls(execFile: ExecFileImpl): number {
  return vi
    .mocked(execFile)
    .mock.calls.filter(
      ([file, args]) =>
        file === "powershell.exe" && (args[3] ?? "").includes(VIDEO_CONTROLLER_SCRIPT),
    ).length;
}

it("parseVideoControllers: array, single object, malformed output, and missing fields", () => {
  expect(parseVideoControllers(singleNvidiaAdapter)).toEqual([
    {
      name: "NVIDIA GeForce RTX 4060",
      pnpDeviceId: "PCI\\VEN_10DE&DEV_2880&SUBSYS_114210DE&REV_A1\\3&11583659&0&00E8",
    },
  ]);
  // ConvertTo-Json emits a single object (not an array) for one row.
  expect(parseVideoControllers(JSON.stringify({ Name: "AMD Radeon Graphics" }))).toEqual([
    { name: "AMD Radeon Graphics", pnpDeviceId: undefined },
  ]);
  expect(parseVideoControllers("not json")).toEqual([]);
  expect(parseVideoControllers("")).toEqual([]);
  // Non-string fields are absent, never stringified into a name.
  expect(parseVideoControllers(JSON.stringify([{ Name: 42, PNPDeviceID: null }]))).toEqual([
    { name: undefined, pnpDeviceId: undefined },
  ]);
});

it("isSingleNvidiaAdapter: independent identity check on the parsed inventory", () => {
  expect(isSingleNvidiaAdapter(parseVideoControllers(singleNvidiaAdapter))).toBe(true);
  expect(isSingleNvidiaAdapter(parseVideoControllers(twoAdapters))).toBe(false);
  // One row without a PNPDeviceID: never verified.
  expect(
    isSingleNvidiaAdapter(parseVideoControllers(JSON.stringify([{ Name: "AMD Radeon Graphics" }]))),
  ).toBe(false);
  // No inventory at all (query failed): never verified.
  expect(isSingleNvidiaAdapter([])).toBe(false);
});

it("singleAdapterName: exactly one real PCI controller with a descriptive name", () => {
  expect(singleAdapterName(parseVideoControllers(singleAmdAdapter))).toBe("AMD Radeon Graphics");
  // Multiple rows: never attach a name by count or order.
  expect(singleAdapterName(parseVideoControllers(twoAdapters))).toBeUndefined();
  // Non-PCI (virtual/ROOT) device: not a real physical controller.
  expect(
    singleAdapterName(
      parseVideoControllers(
        JSON.stringify([{ Name: "Some GPU", PNPDeviceID: "ROOT\\VIRTUAL\\4&1234ABCD&0&0000" }]),
      ),
    ),
  ).toBeUndefined();
  // Generic driver families carry no hardware identity.
  for (const generic of ["Microsoft Basic Display Adapter", "Microsoft Remote Display Adapter"]) {
    expect(
      singleAdapterName(
        parseVideoControllers(
          JSON.stringify([{ Name: generic, PNPDeviceID: "PCI\\VEN_1002&DEV_1" }]),
        ),
      ),
      generic,
    ).toBeUndefined();
  }
  // Empty or missing names are rejected.
  expect(
    singleAdapterName(
      parseVideoControllers(JSON.stringify([{ Name: "   ", PNPDeviceID: "PCI\\VEN_1002&DEV_1" }])),
    ),
  ).toBeUndefined();
  expect(
    singleAdapterName(
      parseVideoControllers(JSON.stringify([{ PNPDeviceID: "PCI\\VEN_1002&DEV_1" }])),
    ),
  ).toBeUndefined();
  expect(singleAdapterName([])).toBeUndefined();
});

it("combineWindowsGpus: 1+1 with independently verified identity merges (WDDM id/activity + NVIDIA VRAM/name)", () => {
  const merged = combineWindowsGpus(
    [wddmReading(42)],
    [nvidiaReading],
    parseVideoControllers(singleNvidiaAdapter),
  );
  expect(merged).toEqual([
    {
      id: `wddm:luid:${LUID_A.hi}:${LUID_A.lo}:phys_0`,
      activityPercent: 42, // WDDM activity wins
      memory: { usedBytes: 2 * 1024 ** 3, totalBytes: 8 * 1024 ** 3 }, // NVIDIA VRAM
      name: "NVIDIA GeForce RTX 4060",
    },
  ]);
});

it("combineWindowsGpus: 1+1 without verified identity never merges (no order/count guessing)", () => {
  // Two physical controllers: the merge case is not established.
  expect(
    combineWindowsGpus([wddmReading(42)], [nvidiaReading], parseVideoControllers(twoAdapters)),
  ).toEqual([wddmReading(42)]);

  // One controller, but not NVIDIA: still not the NVIDIA merge.
  const amd = parseVideoControllers(
    JSON.stringify([{ Name: "AMD Radeon RX 7800", PNPDeviceID: "PCI\\VEN_1002&DEV_744C" }]),
  );
  expect(combineWindowsGpus([wddmReading(42)], [nvidiaReading], amd)).toEqual([wddmReading(42)]);

  // Query failed (no inventory): never verified; activity is preserved.
  expect(combineWindowsGpus([wddmReading(42)], [nvidiaReading], [])).toEqual([wddmReading(42)]);
});

it("combineWindowsGpus: WDDM preferred for multi-adapter coverage; NVIDIA alone when WDDM is empty", () => {
  const rows = parseVideoControllers(singleNvidiaAdapter);
  const both = [wddmReading(10), wddmReading(20)];
  expect(combineWindowsGpus(both, [nvidiaReading], rows)).toEqual(both);
  expect(combineWindowsGpus([], [nvidiaReading], rows)).toEqual([nvidiaReading]);
  // WDDM-only with no usable inventory: the reading stays nameless.
  expect(combineWindowsGpus([wddmReading(10)], [], [])).toEqual([wddmReading(10)]);
});

it("combineWindowsGpus: a single WDDM reading is named only from exactly one real PCI controller", () => {
  // The WDDM-only single-adapter case (AMD/Intel included) gets the one
  // controller's descriptive name — never by count or order.
  const named = combineWindowsGpus([wddmReading(42)], [], parseVideoControllers(singleAmdAdapter));
  expect(named).toEqual([{ ...wddmReading(42), name: "AMD Radeon Graphics" }]);

  // Two controllers: no name is attached to the single measured reading.
  const two = combineWindowsGpus([wddmReading(42)], [], parseVideoControllers(twoAdapters));
  expect(two).toEqual([wddmReading(42)]);

  // Generic basic/remote names are never used.
  const basic = combineWindowsGpus(
    [wddmReading(42)],
    [],
    parseVideoControllers(
      JSON.stringify([
        { Name: "Microsoft Basic Display Adapter", PNPDeviceID: "PCI\\VEN_1002&DEV_1" },
      ]),
    ),
  );
  expect(basic).toEqual([wddmReading(42)]);
});

it("probeWindowsGpus: end-to-end with a fake host (no real subprocess)", async () => {
  const wddmJson = engineRows([
    [engineName(100, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 40],
    [engineName(200, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 70],
  ]);
  const nvidiaCsv = "GPU-uuid-1,NVIDIA GeForce RTX 4060,0000:01:00.0,55,2048,8192";
  const execFile = vi.fn(async (file: string, args: readonly string[]): Promise<ExecOutcome> => {
    if (file === "nvidia-smi") return { ok: true, stdout: nvidiaCsv };
    if (file === "powershell.exe") {
      const command = args[3] ?? "";
      if (command.includes(WDDM_SCRIPT)) return { ok: true, stdout: wddmJson };
      if (command.includes(VIDEO_CONTROLLER_SCRIPT))
        return { ok: true, stdout: singleNvidiaAdapter };
    }
    return { ok: false, reason: "spawn-error" };
  });

  const gpus = await probeWindowsGpus(execFile);
  expect(gpus).toEqual([
    {
      id: `wddm:luid:${LUID_A.hi}:${LUID_A.lo}:phys_0`,
      activityPercent: 100,
      memory: { usedBytes: 2048 * 1024 ** 2, totalBytes: 8192 * 1024 ** 2 },
      name: "NVIDIA GeForce RTX 4060",
    },
  ]);
  // The inventory was queried exactly once and reused for the verification.
  expect(countVideoCalls(execFile)).toBe(1);

  // WDDM class unavailable (CIM error) → NVIDIA-only fallback.
  const noWddm: ExecFileImpl = vi.fn(
    async (file: string, args: readonly string[]): Promise<ExecOutcome> => {
      if (file === "nvidia-smi") return { ok: true, stdout: nvidiaCsv };
      if (file === "powershell.exe" && (args[3] ?? "").includes(VIDEO_CONTROLLER_SCRIPT)) {
        return { ok: true, stdout: singleNvidiaAdapter };
      }
      return { ok: false, reason: "nonzero" };
    },
  );
  const fallback = await probeWindowsGpus(noWddm);
  expect(fallback).toHaveLength(1);
  expect(fallback[0].id).toBe("nvidia:GPU-uuid-1");
  expect(fallback[0].memory).toEqual({ usedBytes: 2048 * 1024 ** 2, totalBytes: 8192 * 1024 ** 2 });
});

it("probeWindowsGpus: nvidia-smi absent → WDDM rows only (no duplication)", async () => {
  const gpus = parseNvidiaSmiCsv("GPU-uuid-1,NVIDIA GeForce RTX 4060,0000:01:00.0,55,2048,8192");
  expect(gpus).toHaveLength(1);
  const wddmJson = engineRows([[engineName(100, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 40]]);
  const execFile = powershellFake({ wddm: wddmJson, video: singleNvidiaAdapter });
  const result = await probeWindowsGpus(execFile);
  expect(result).toHaveLength(1);
  expect(result[0].id.startsWith("wddm:")).toBe(true);
});

it("probeWindowsGpus: WDDM-only single adapter is named from the reused CIM inventory", async () => {
  const wddmJson = engineRows([[engineName(100, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 40]]);
  const execFile = powershellFake({ wddm: wddmJson, video: singleAmdAdapter });
  const result = await probeWindowsGpus(execFile);
  expect(result).toEqual([
    {
      id: `wddm:luid:${LUID_A.hi}:${LUID_A.lo}:phys_0`,
      activityPercent: 40,
      name: "AMD Radeon Graphics",
    },
  ]);
  // Exactly one CIM command for the whole pass (verification + naming share it).
  expect(countVideoCalls(execFile)).toBe(1);
});

it("probeWindowsGpus: multiple WDDM readings skip the CIM query entirely (nothing to name)", async () => {
  const wddmJson = engineRows([
    [engineName(1, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 10],
    [engineName(1, "0x00000000", "0x00007001", 0, 0, "3D"), 20],
  ]);
  const execFile = powershellFake({ wddm: wddmJson });
  const result = await probeWindowsGpus(execFile);
  expect(result).toHaveLength(2);
  expect(result.every((r) => r.name === undefined)).toBe(true);
  // No name could be attached safely (two adapters), so no CIM command runs.
  expect(countVideoCalls(execFile)).toBe(0);
});

it("probeWindowsGpus: a failed CIM query keeps the WDDM activity (nameless, never suppressed)", async () => {
  const wddmJson = engineRows([[engineName(100, LUID_A.hi, LUID_A.lo, 0, 0, "3D"), 40]]);
  const execFile = powershellFake({ wddm: wddmJson, video: { ok: false, reason: "timeout" } });
  const result = await probeWindowsGpus(execFile);
  expect(result).toEqual([
    { id: `wddm:luid:${LUID_A.hi}:${LUID_A.lo}:phys_0`, activityPercent: 40 },
  ]);
});
