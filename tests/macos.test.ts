import { it, expect, vi } from "vitest";
import { IOREG_COMMAND, parseIoregAccelerators, probeMacosGpus } from "../src/gpu/macos.ts";
import type { ExecFileImpl, ExecOutcome } from "../src/exec.ts";

function ioregOutput(
  accelerators: Array<{
    id: string;
    utilization?: string;
    extra?: string;
    /** Raw `"model"` value (quoted string or hex blob), appended to the node. */
    model?: string;
  }>,
): string {
  const lines: string[] = [
    "+-o Root  <class IORegistryEntry, id 0x100000100, registered, matched, active, busy>",
    "  {",
    "  }",
  ];
  for (const accel of accelerators) {
    lines.push(
      `  +-o IOAccelerator@f7000000  <class IOAccelerator, id ${accel.id}, registered, matched, active, busy>`,
      "    {",
    );
    if (accel.utilization !== undefined) {
      // ioreg flattened-plist dicts separate entries with `;`.
      lines.push(
        `      "PerformanceStatistics" = {"Device Utilization %" = ${accel.utilization};"Device Temperature" = 50};`,
      );
    } else if (accel.extra !== undefined) {
      lines.push(`      "PerformanceStatistics" = {${accel.extra};};`);
    }
    if (accel.model !== undefined) {
      lines.push(`      "model" = ${accel.model};`);
    }
    lines.push('      "IOClass" = "IOAccelerator";');
    lines.push("    }");
  }
  return lines.join("\n");
}

it("parseIoregAccelerators: one record per independently observed IOAccelerator", () => {
  const text = ioregOutput([
    { id: "0x100000456", utilization: "45" },
    { id: "0x100000789", utilization: "7" },
  ]);
  expect(parseIoregAccelerators(text)).toEqual([
    { id: "macos:ioaccelerator:0x100000456", activityPercent: 45 },
    { id: "macos:ioaccelerator:0x100000789", activityPercent: 7 },
  ]);
});

it("parseIoregAccelerators: key absent → omitted, activity never invented", () => {
  const text = ioregOutput([
    { id: "0x1", utilization: "10" },
    { id: "0x2", extra: '"Device Temperature" = 50' },
  ]);
  expect(parseIoregAccelerators(text)).toEqual([
    { id: "macos:ioaccelerator:0x1", activityPercent: 10 },
  ]);
});

it("parseIoregAccelerators: non-numeric or out-of-range values are dropped", () => {
  expect(parseIoregAccelerators(ioregOutput([{ id: "0x1", utilization: "N/A" }]))).toEqual([]);
  expect(parseIoregAccelerators(ioregOutput([{ id: "0x1", utilization: "150" }]))).toEqual([]);
  expect(parseIoregAccelerators(ioregOutput([{ id: "0x1", utilization: "-3" }]))).toEqual([]);
});

it("parseIoregAccelerators: memory is never parsed from ioreg; garbage output → []", () => {
  const readings = parseIoregAccelerators(ioregOutput([{ id: "0x1", utilization: "10" }]));
  expect(readings[0].memory).toBeUndefined();
  expect(parseIoregAccelerators("total garbage, no nodes at all")).toEqual([]);
  expect(parseIoregAccelerators("")).toEqual([]);
});

it("probeMacosGpus: uses the fixed read-only query and degrades to [] on failure", async () => {
  const execFile = vi.fn(async (file: string, _args: readonly string[]): Promise<ExecOutcome> => {
    if (file === "ioreg") {
      return { ok: true, stdout: ioregOutput([{ id: "0x1", utilization: "33" }]) };
    }
    return { ok: false, reason: "spawn-error" };
  });
  const gpus = await probeMacosGpus(execFile);
  expect(gpus).toEqual([{ id: "macos:ioaccelerator:0x1", activityPercent: 33 }]);
  expect(execFile).toHaveBeenCalledWith("ioreg", IOREG_COMMAND, expect.anything(), undefined);

  const timeout: ExecFileImpl = async () => ({ ok: false, reason: "timeout" });
  expect(await probeMacosGpus(timeout)).toEqual([]);
});

// ---------------------------------------------------------------------------
// The node's own "model" property (quoted string or validated printable
// UTF-8 hex; exact key; no ancestor inference; generic/bogus rejected)
// ---------------------------------------------------------------------------

const hexOf = (text: string): string => Buffer.from(text, "utf8").toString("hex");

it("parseIoregAccelerators: the node's own quoted model names the reading", () => {
  const text = ioregOutput([
    { id: "0x1", utilization: "45", model: '"Apple M2 Max"' },
    { id: "0x2", utilization: "7" }, // no model: stays activity-only
  ]);
  expect(parseIoregAccelerators(text)).toEqual([
    { id: "macos:ioaccelerator:0x1", activityPercent: 45, name: "Apple M2 Max" },
    { id: "macos:ioaccelerator:0x2", activityPercent: 7 },
  ]);
});

it("parseIoregAccelerators: a printable UTF-8 hex model is decoded (NUL padding trimmed)", () => {
  const text = ioregOutput([
    { id: "0x1", utilization: "10", model: `<${hexOf("Apple M3 Max")}>` },
    // Trailing NUL padding (00 bytes) is stripped, not part of the name.
    { id: "0x2", utilization: "20", model: `<${hexOf("Radeon Pro 5500M") + "0000"}>` },
    // A raw NUL inside the quoted form is stripped the same way.
    { id: "0x3", utilization: "30", model: `"Radeon Pro 560\u0000"` },
  ]);
  expect(parseIoregAccelerators(text)).toEqual([
    { id: "macos:ioaccelerator:0x1", activityPercent: 10, name: "Apple M3 Max" },
    { id: "macos:ioaccelerator:0x2", activityPercent: 20, name: "Radeon Pro 5500M" },
    { id: "macos:ioaccelerator:0x3", activityPercent: 30, name: "Radeon Pro 560" },
  ]);
});

it("parseIoregAccelerators: generic or bogus model values are rejected (activity preserved)", () => {
  const bogus: Array<[string, string]> = [
    ["empty quoted", '""'],
    ["whitespace quoted", '"   "'],
    ["NUL-only quoted", '"' + "\u0000\u0000" + '"'],
    ["literal unknown", '"unknown"'],
    ["literal UNKNOWN", '"UNKNOWN"'],
    ["empty hex blob", "<>"],
    ["hex with control chars", `<${hexOf("Bad\u0001Name")}>`],
    ["hex that is not UTF-8", "<ff>"],
    ["odd-length hex", "<417>"],
    ["not a string or blob", "42"],
    ["unescaped backslash", '"Radeon\\u00AE"'],
  ];
  for (const [label, model] of bogus) {
    const text = ioregOutput([{ id: "0x1", utilization: "45", model }]);
    expect(parseIoregAccelerators(text), label).toEqual([
      { id: "macos:ioaccelerator:0x1", activityPercent: 45 },
    ]);
  }
});

it('parseIoregAccelerators: only the exact "model" key matches (never a lookalike)', () => {
  for (const key of ["iomodel", "model2", "Model", "MODEL", "model name"]) {
    const text = ioregOutput([{ id: "0x1", utilization: "45", model: undefined }]).replace(
      '      "IOClass" = "IOAccelerator";',
      `      "${key}" = "Bogus Value";\n      "IOClass" = "IOAccelerator";`,
    );
    expect(parseIoregAccelerators(text), key).toEqual([
      { id: "macos:ioaccelerator:0x1", activityPercent: 45 },
    ]);
  }
});

it("parseIoregAccelerators: a model is never inferred from an ancestor node", () => {
  // The model lives in the ROOT block (an ancestor), not in the
  // IOAccelerator node's own block: the reading stays nameless.
  const text = [
    "+-o Root  <class IORegistryEntry, id 0x100000100, registered, matched, active, busy>",
    "  {",
    '    "model" = "Mac14,10";',
    "  }",
    "  +-o IOAccelerator@f7000000  <class IOAccelerator, id 0x1, registered, matched, active, busy>",
    "    {",
    '      "PerformanceStatistics" = {"Device Utilization %" = 45;};',
    '      "IOClass" = "IOAccelerator";',
    "    }",
  ].join("\n");
  expect(parseIoregAccelerators(text)).toEqual([
    { id: "macos:ioaccelerator:0x1", activityPercent: 45 },
  ]);
});

it("parseIoregAccelerators: models never cross nodes (no blind combination by enumeration)", () => {
  const text = ioregOutput([
    { id: "0x1", utilization: "45", model: '"Apple M2 Max"' },
    { id: "0x2", utilization: "7", model: '"Apple M2 Pro"' },
    { id: "0x3", utilization: "3" },
  ]);
  expect(parseIoregAccelerators(text)).toEqual([
    { id: "macos:ioaccelerator:0x1", activityPercent: 45, name: "Apple M2 Max" },
    { id: "macos:ioaccelerator:0x2", activityPercent: 7, name: "Apple M2 Pro" },
    { id: "macos:ioaccelerator:0x3", activityPercent: 3 },
  ]);
});

it("parseIoregAccelerators: nodes without activity stay omitted even with a model", () => {
  const text = ioregOutput([{ id: "0x1", model: '"Apple M2 Max"' }]);
  expect(parseIoregAccelerators(text)).toEqual([]);
});

it("probeMacosGpus: names come from ioreg alone (no system_profiler fallback command)", async () => {
  const execFile = vi.fn(async (file: string, _args: readonly string[]): Promise<ExecOutcome> => {
    if (file === "ioreg") {
      return {
        ok: true,
        stdout: ioregOutput([{ id: "0x1", utilization: "33", model: '"Apple M3"' }]),
      };
    }
    return { ok: false, reason: "spawn-error" };
  });
  const gpus = await probeMacosGpus(execFile);
  expect(gpus).toEqual([{ id: "macos:ioaccelerator:0x1", activityPercent: 33, name: "Apple M3" }]);
  // Exactly one bounded command per pass: ioreg only.
  expect(execFile).toHaveBeenCalledTimes(1);
  expect(execFile.mock.calls[0][0]).toBe("ioreg");
});
