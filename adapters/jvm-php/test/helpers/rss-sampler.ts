/**
 * Samples the resident memory of worker child processes: pids come from the sidecar process
 * registry, sizes from the operating system (Linux /proc, macOS ps, Windows tasklist). It keeps the
 * largest value seen per pid. A platform without a probe reports no samples.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { onSidecarProcessEvent } from "@causoryn/sidecar-ipc";

const run = promisify(execFile);
const MIB = 1024 * 1024;

/** Resident memory of `pid` in bytes, or `undefined` when it cannot be read. */
export async function readRssBytes(pid: number): Promise<number | undefined> {
  try {
    if (process.platform === "linux") {
      const status = await readFile(`/proc/${String(pid)}/status`, "utf8");
      const peak = /^VmHWM:\s+(\d+)\s+kB/m.exec(status)?.[1] ?? /^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1];
      return peak === undefined ? undefined : Number(peak) * 1024;
    }
    if (process.platform === "darwin") {
      const { stdout } = await run("ps", ["-o", "rss=", "-p", String(pid)], { timeout: 2_000, windowsHide: true });
      const kb = Number(stdout.trim());
      return Number.isFinite(kb) && kb > 0 ? kb * 1024 : undefined;
    }
    if (process.platform === "win32") {
      const { stdout } = await run("tasklist", ["/FI", `PID eq ${String(pid)}`, "/FO", "CSV", "/NH"], {
        timeout: 4_000,
        windowsHide: true,
      });
      const columns = (stdout.trim().split(/\r?\n/)[0] ?? "").match(/"([^"]*)"/g);
      const kb = Number((columns?.[4] ?? "").replace(/[^0-9]/g, ""));
      return Number.isFinite(kb) && kb > 0 ? kb * 1024 : undefined;
    }
  } catch {
    // The process is gone or the probe is not permitted: no sample.
  }
  return undefined;
}

/** Tracks every sidecar process started while it runs and records its peak resident memory. */
export class ChildRssSampler {
  private readonly peaks = new Map<number, number>();
  private readonly live = new Set<number>();
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe: (() => void) | undefined;
  private busy = false;

  start(intervalMs = 100): void {
    this.unsubscribe = onSidecarProcessEvent((event) => {
      if (event.type === "spawned") this.live.add(event.pid);
      else this.live.delete(event.pid);
      if (event.type === "spawned" && !this.peaks.has(event.pid)) this.peaks.set(event.pid, 0);
    });
    this.timer = setInterval(() => void this.sample(), intervalMs);
  }

  private async sample(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await Promise.all(
        [...this.live].map(async (pid) => {
          const bytes = await readRssBytes(pid);
          if (bytes !== undefined && bytes > (this.peaks.get(pid) ?? 0)) this.peaks.set(pid, bytes);
        }),
      );
    } finally {
      this.busy = false;
    }
  }

  /** Stops sampling; returns the peak of each child in MiB (0 means no sample was obtained). */
  stop(): { readonly peaksMiB: readonly number[]; readonly totalMiB: number } {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.unsubscribe?.();
    const peaksMiB = [...this.peaks.values()].map((bytes) => Math.round((bytes / MIB) * 10) / 10);
    return { peaksMiB, totalMiB: Math.round(peaksMiB.reduce((sum, value) => sum + value, 0) * 10) / 10 };
  }
}
