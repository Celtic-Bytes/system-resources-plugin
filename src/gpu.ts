import {
  realpath as fsRealpath,
  readdir as fsReaddir,
  readFile as fsReadFile,
} from "node:fs/promises";
import type { GpuReading } from "./metrics.ts";
import { defaultExecFile, type ExecFileImpl } from "./exec.ts";
import { probeAmdDrm, type DrmSysfs } from "./gpu/linux.ts";
import { probeNvidiaSmi } from "./gpu/nvidia.ts";
import { probeWindowsGpus } from "./gpu/windows.ts";
import { probeMacosGpus } from "./gpu/macos.ts";

/** Injectable dependencies for one GPU discovery pass. */
export interface GpuProbeDeps {
  readonly platform: NodeJS.Platform;
  readonly execFile: ExecFileImpl;
  readonly sysfs: DrmSysfs;
}

/** Default (production) dependencies: Node fs + execFile, no shell. */
export function defaultGpuDeps(): GpuProbeDeps {
  return {
    platform: process.platform,
    execFile: defaultExecFile,
    sysfs: {
      readdir: (dir) => fsReaddir(dir),
      realPath: (path) => fsRealpath(path),
      readFile: (path) => fsReadFile(path, "utf8"),
    },
  };
}

/**
 * Discover physical GPUs for the current platform (best effort; data
 * integrity over availability):
 * - linux: AMD via DRM sysfs + NVIDIA via nvidia-smi, combined as distinct
 *   sources and deduplicated by identity. AMD names are enriched from a
 *   bounded lspci lookup of each card's own validated PCI slot (nameless
 *   when unavailable; activity never depends on it);
 * - win32: WDDM CIM counter + optional NVIDIA CLI, conservative merge
 *   policy (see gpu/windows.ts);
 * - darwin: read-only ioreg IOAccelerator scan;
 * - anything else: no GPUs reported.
 *
 * Returns [] (absence) on any failure — never synthetic hardware.
 */
export async function readGpus(deps: GpuProbeDeps, signal?: AbortSignal): Promise<GpuReading[]> {
  switch (deps.platform) {
    case "linux": {
      const [amdOutcome, nvidiaOutcome] = await Promise.allSettled([
        probeAmdDrm(deps.sysfs, { execFile: deps.execFile, signal }),
        probeNvidiaSmi(deps.execFile, signal),
      ]);
      const amd = amdOutcome.status === "fulfilled" ? amdOutcome.value : [];
      const nvidia = nvidiaOutcome.status === "fulfilled" ? nvidiaOutcome.value : [];
      const byId = new Map<string, GpuReading>();
      for (const reading of [...amd, ...nvidia]) {
        if (!byId.has(reading.id)) byId.set(reading.id, reading);
      }
      return [...byId.values()];
    }
    case "win32":
      return probeWindowsGpus(deps.execFile, signal);
    case "darwin":
      return probeMacosGpus(deps.execFile, signal);
    default:
      return [];
  }
}
