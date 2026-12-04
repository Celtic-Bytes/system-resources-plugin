import { execFile } from "node:child_process";

/** Hard bounds for one child-process probe. */
export interface ExecBounds {
  /** Kill the child after this many milliseconds. */
  readonly timeoutMs: number;
  /** Maximum captured output in bytes. */
  readonly maxBuffer: number;
}

export type ExecFailureReason = "timeout" | "aborted" | "spawn-error" | "nonzero";

/** Structured outcome of a bounded command probe. */
export type ExecOutcome =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly reason: ExecFailureReason };

/**
 * Seam for running a fixed, no-shell command. The default uses
 * `child_process.execFile` (never a shell) with fixed args, a hard timeout,
 * maxBuffer, and windowsHide. Tests inject a fake to stay offline.
 */
export type ExecFileImpl = (
  file: string,
  args: readonly string[],
  bounds: ExecBounds,
  signal?: AbortSignal,
) => Promise<ExecOutcome>;

/** Default runner: execFile with fixed options and structured outcomes. */
export const defaultExecFile: ExecFileImpl = (file, args, bounds, signal) => {
  if (signal?.aborted) return Promise.resolve({ ok: false, reason: "aborted" });
  return new Promise<ExecOutcome>((resolve) => {
    let settled = false;
    let aborted = false;
    const settle = (outcome: ExecOutcome): void => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => {
      aborted = true;
      child.kill("SIGKILL");
    };
    const child = execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout: bounds.timeoutMs,
        maxBuffer: bounds.maxBuffer,
        windowsHide: true,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        if (aborted) return settle({ ok: false, reason: "aborted" });
        if (error) {
          const err = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string | null;
          };
          const message = typeof err.message === "string" ? err.message : "";
          // maxBuffer overflow: Node reports it via the error code/message
          // (the child may also be marked killed); treat it as a spawn-class
          // failure, not a timeout.
          if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || message.includes("maxBuffer")) {
            return settle({ ok: false, reason: "spawn-error" });
          }
          if (err.killed || err.signal) return settle({ ok: false, reason: "timeout" });
          if (typeof err.code === "string" && err.code !== "") {
            return settle({ ok: false, reason: "spawn-error" });
          }
          return settle({ ok: false, reason: "nonzero" });
        }
        settle({ ok: true, stdout: String(stdout ?? "") });
      },
    );
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
};
