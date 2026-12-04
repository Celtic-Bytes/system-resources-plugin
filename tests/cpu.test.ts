import { it, expect } from "vitest";
import {
  aggregateCpus,
  cpuUsageFromDelta,
  CpuDeltaTracker,
  normalizeCpuModel,
  type CpuCore,
} from "../src/cpu.ts";

function core(user: number, idle: number, system = 0): CpuCore {
  return { times: { user, nice: 0, system, idle, irq: 0 } };
}

it("aggregateCpus: sums all counters across cores", () => {
  // core(10, 87, 2) → 10+0+2+87+0 = 99; core(20, 77) → 20+77 = 97
  const agg = aggregateCpus([core(10, 87, 2), core(20, 77)]);
  expect(agg).toEqual({ coreCount: 2, total: 196, idle: 164 });
});

it("aggregateCpus: an empty sample is invalid", () => {
  expect(aggregateCpus([])).toBeNull();
});

it("aggregateCpus: missing or invalid counters invalidate the whole sample", () => {
  expect(
    aggregateCpus([{ times: { user: 1, nice: 0, system: 0, idle: 0, irq: Number.NaN } }]),
  ).toBeNull();
  expect(aggregateCpus([core(-1, 0)])).toBeNull();
  expect(
    aggregateCpus([
      {
        times: { user: 1, nice: 0, system: 0, idle: 0 } as unknown as CpuCore["times"],
      } as unknown as CpuCore,
    ]),
  ).toBeNull();
  expect(aggregateCpus([null as unknown as CpuCore])).toBeNull();
});

it("cpuUsageFromDelta: a normal delta yields a bounded percentage", () => {
  const prev = aggregateCpus([core(0, 100), core(0, 100)]);
  const next = aggregateCpus([core(50, 150), core(0, 100)]);
  // dTotal = 100, dIdle = 50 → 50%
  expect(cpuUsageFromDelta(prev!, next!)).toBe(50);
});

it("cpuUsageFromDelta: a core-count change yields no delta", () => {
  const prev = aggregateCpus([core(0, 100)]);
  const next = aggregateCpus([core(0, 100), core(0, 100)]);
  expect(cpuUsageFromDelta(prev!, next!)).toBeNull();
});

it("cpuUsageFromDelta: zero elapsed time yields no delta", () => {
  const prev = aggregateCpus([core(10, 90)]);
  const next = aggregateCpus([core(10, 90)]);
  expect(cpuUsageFromDelta(prev!, next!)).toBeNull();
});

it("cpuUsageFromDelta: counter resets (backwards idle/total) yield no delta", () => {
  const prev = aggregateCpus([core(0, 100)]);
  const resetIdle = aggregateCpus([core(50, 40)]); // dTotal < 0: full reset
  expect(cpuUsageFromDelta(prev!, resetIdle!)).toBeNull();
  // A busy counter goes backwards while idle keeps counting: dIdle > dTotal.
  const prev2 = aggregateCpus([core(100, 100)]);
  const userReset = aggregateCpus([core(50, 400)]); // dTotal = 250, dIdle = 300
  expect(cpuUsageFromDelta(prev2!, userReset!)).toBeNull();
});

it("CpuDeltaTracker: the first sample only primes; the second yields a delta", () => {
  const tracker = new CpuDeltaTracker();
  expect(tracker.update(aggregateCpus([core(0, 100)])!)).toBeNull();
  // dTotal = 100, dIdle = 90 → 10%
  expect(tracker.update(aggregateCpus([core(10, 190)])!)).toBe(10);
});

it("CpuDeltaTracker: an invalid sample keeps the last valid baseline", () => {
  const tracker = new CpuDeltaTracker();
  tracker.update(aggregateCpus([core(0, 100)])!);
  expect(tracker.update(null)).toBeNull();
  // dTotal = 100, dIdle = 90 → 10%
  expect(tracker.update(aggregateCpus([core(10, 190)])!)).toBe(10);
});

it("CpuDeltaTracker: a core-count change re-baselines without poisoning later ticks", () => {
  const tracker = new CpuDeltaTracker();
  tracker.update(aggregateCpus([core(0, 100)])!);
  expect(tracker.update(aggregateCpus([core(0, 100), core(0, 100)])!)).toBeNull();
  // Now diffed against the two-core baseline: dTotal = 20, dIdle = 10 → 50%
  expect(tracker.update(aggregateCpus([core(10, 110), core(0, 100)])!)).toBe(50);
});

it("CpuDeltaTracker: reset() drops the baseline", () => {
  const tracker = new CpuDeltaTracker();
  tracker.update(aggregateCpus([core(0, 100)])!);
  tracker.reset();
  expect(tracker.update(aggregateCpus([core(10, 110)])!)).toBeNull();
});

it("normalizeCpuModel: trims whitespace; empty/whitespace-only is absence", () => {
  expect(normalizeCpuModel("  AMD RYZEN AI MAX+ 392  ")).toBe("AMD RYZEN AI MAX+ 392");
  expect(normalizeCpuModel("")).toBeUndefined();
  expect(normalizeCpuModel("   ")).toBeUndefined();
  expect(normalizeCpuModel(undefined)).toBeUndefined();
});

it("normalizeCpuModel: trims ONLY the exact delimited integrated-GPU suffix", () => {
  // The real brand string of the verification workspace: the ` w/ Radeon ...`
  // suffix duplicates the separately reported GPU and is trimmed at the
  // exact delimiter.
  expect(normalizeCpuModel("AMD RYZEN AI MAX+ 392 w/ Radeon 8060S")).toBe("AMD RYZEN AI MAX+ 392");
  // A genuinely short core still trims when the delimiter is present.
  expect(normalizeCpuModel("AMD w/ Radeon Graphics")).toBe("AMD");
  // Any other wording is untouched: the provider's model is never reworded.
  expect(normalizeCpuModel("AMD Ryzen 7 5800X with Radeon Vega")).toBe(
    "AMD Ryzen 7 5800X with Radeon Vega",
  );
  expect(normalizeCpuModel("Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz")).toBe(
    "Intel(R) Core(TM) i7-9750H CPU @ 2.60GHz",
  );
  expect(normalizeCpuModel("Apple M2 Pro")).toBe("Apple M2 Pro");
  // Leading whitespace is trimmed first; the suffix delimiter needs its
  // leading space, so a bare "w/ Radeon ..." prefix is not a match.
  expect(normalizeCpuModel(" w/ Radeon 8060S")).toBe("w/ Radeon 8060S");
});
