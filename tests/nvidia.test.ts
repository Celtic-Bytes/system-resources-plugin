import { it, expect, vi } from "vitest";
import { NVIDIA_SMI_QUERY, parseNvidiaSmiCsv, probeNvidiaSmi } from "../src/gpu/nvidia.ts";
import type { ExecFileImpl, ExecOutcome } from "../src/exec.ts";

const ROW = (
  uuid: string,
  name: string,
  busId: string,
  util: string,
  usedMiB: string,
  totalMiB: string,
): string => [uuid, name, busId, util, usedMiB, totalMiB].join(",");

it("parseNvidiaSmiCsv: a full row exposes id, name, activity, and the MiB memory pair", () => {
  const [reading] = parseNvidiaSmiCsv(
    ROW("GPU-abc-123", "NVIDIA GeForce RTX 4060 Ti", "0000:01:00.0", "61", "3276", "8192"),
  );
  expect(reading).toEqual({
    id: "nvidia:GPU-abc-123",
    name: "NVIDIA GeForce RTX 4060 Ti",
    activityPercent: 61,
    memory: { usedBytes: 3276 * 1024 ** 2, totalBytes: 8192 * 1024 ** 2 },
    pciBusId: "0000:01:00.0",
  });
});

it("parseNvidiaSmiCsv: N/A fields are omitted, never zero-filled or invented", () => {
  const [reading] = parseNvidiaSmiCsv(ROW("N/A", "NVIDIA T4", "0000:00:01.0", "N/A", "N/A", "N/A"));
  expect(reading).toEqual({
    id: "nvidia:pci:0000:00:01.0",
    name: "NVIDIA T4",
    pciBusId: "0000:00:01.0",
  });
  expect(reading.activityPercent).toBeUndefined();
  expect(reading.memory).toBeUndefined();
});

it("parseNvidiaSmiCsv: a valid zero stays a valid zero", () => {
  const [reading] = parseNvidiaSmiCsv(ROW("GPU-z", "Card", "0000:01:00.0", "0", "0", "8192"));
  expect(reading.activityPercent).toBe(0);
  expect(reading.memory).toEqual({ usedBytes: 0, totalBytes: 8192 * 1024 ** 2 });
});

it("parseNvidiaSmiCsv: the memory pair needs both numeric values with a valid total", () => {
  const [invalidPair] = parseNvidiaSmiCsv(ROW("GPU-1", "A", "0000:01:00.0", "10", "9000", "8192"));
  expect(invalidPair.memory).toBeUndefined(); // used > total
  const [zeroTotal] = parseNvidiaSmiCsv(ROW("GPU-2", "B", "0000:01:00.0", "10", "0", "0"));
  expect(zeroTotal.memory).toBeUndefined();
  const [partial] = parseNvidiaSmiCsv(ROW("GPU-3", "C", "0000:01:00.0", "10", "N/A", "8192"));
  expect(partial.memory).toBeUndefined();
});

it("parseNvidiaSmiCsv: activity is never computed from memory, and is clamped", () => {
  const [noActivity] = parseNvidiaSmiCsv(ROW("GPU-4", "D", "0000:01:00.0", "N/A", "100", "8192"));
  expect(noActivity.activityPercent).toBeUndefined();
  const [over] = parseNvidiaSmiCsv(ROW("GPU-5", "E", "0000:01:00.0", "140", "100", "8192"));
  expect(over.activityPercent).toBeUndefined();
});

it("parseNvidiaSmiCsv: rows without a usable identity or any field are dropped", () => {
  expect(parseNvidiaSmiCsv(ROW("N/A", "N/A", "not-a-bus-id", "N/A", "N/A", "N/A"))).toEqual([]);
  expect(parseNvidiaSmiCsv("too,few,fields")).toEqual([]);
  expect(parseNvidiaSmiCsv("")).toEqual([]);
});

it("parseNvidiaSmiCsv: multiple GPUs keep their order and identities", () => {
  const text = [
    ROW("GPU-b", "Card B", "0000:02:00.0", "10", "100", "8192"),
    ROW("GPU-a", "Card A", "0000:01:00.0", "20", "200", "4096"),
  ].join("\n");
  const readings = parseNvidiaSmiCsv(text);
  expect(readings.map((r) => r.id)).toEqual(["nvidia:GPU-b", "nvidia:GPU-a"]);
});

it("probeNvidiaSmi: uses the fixed query and degrades to [] on any failure", async () => {
  const execFile = vi.fn(async (file: string, _args: readonly string[]): Promise<ExecOutcome> => {
    if (file === "nvidia-smi")
      return { ok: true, stdout: ROW("GPU-1", "X", "0000:01:00.0", "5", "1", "8") };
    return { ok: false, reason: "spawn-error" };
  });
  const [reading] = await probeNvidiaSmi(execFile);
  expect(reading?.id).toBe("nvidia:GPU-1");
  expect(execFile).toHaveBeenCalledWith(
    "nvidia-smi",
    NVIDIA_SMI_QUERY,
    expect.anything(),
    undefined,
  );

  const timeout: ExecFileImpl = async () => ({ ok: false, reason: "timeout" });
  expect(await probeNvidiaSmi(timeout)).toEqual([]);
  const spawnError: ExecFileImpl = async () => ({ ok: false, reason: "spawn-error" });
  expect(await probeNvidiaSmi(spawnError)).toEqual([]);
});
