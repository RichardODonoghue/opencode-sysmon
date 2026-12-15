// Runtime sampling. Spawns system tools and merges their output into
// Snapshots. macOS/Apple-Silicon fast path is a long-lived `macmon pipe`
// (JSON lines, no sudo); everything else degrades to short polls.
//
// Uses node:child_process (Bun implements it; the TUI host runs on Bun).
import { spawn, execFile } from "node:child_process"
import { existsSync, readFileSync, readdirSync, accessSync, constants } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  emptySnapshot,
  mergeSnapshot,
  parseIoregGpu,
  parseMacmonLine,
  parseMeminfo,
  parseNvidiaSmi,
  parseProcStat,
  parsePsTop,
  cpuPctFromProcStat,
  parseTop,
  parseVmStat,
  type Snapshot,
} from "./metrics.ts"

export interface PollerOptions {
  intervalMs?: number // macmon sample interval / fallback poll interval
  platform?: string
}

/** `primary` marks a fresh headline sample (macmon line / procfs or fallback tick),
 * as opposed to an auxiliary merge (ioreg/ps/sysctl). History pushes only on primary. */
type Emit = (snap: Snapshot, primary: boolean) => void

function executable(name: string, extraDirs: string[] = []): string | undefined {
  const dirs = [
    ...extraDirs,
    ...(((process.env.PATH ?? "") + ":/opt/homebrew/bin:/usr/local/bin").split(":").filter(Boolean)),
    join(homedir(), ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ]
  for (const d of dirs) {
    const p = join(d, name)
    try {
      accessSync(p, constants.X_OK)
      if (existsSync(p)) return p
    } catch {
      // keep looking
    }
  }
  return undefined
}

function execFileText(file: string, args: string[], timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout)
    })
  })
}

/**
 * Start sampling. Returns a stop function. `onSnapshot` receives merged
 * snapshots; fields absent from a source stay absent (UI renders "--").
 */
export function startPolling(onSnapshot: Emit, opts: PollerOptions = {}): () => void {
  const platform = opts.platform ?? process.platform
  const intervalMs = Math.max(500, opts.intervalMs ?? 1500)
  const cleanups: Array<() => void> = []
  let stopped = false
  const emit: Emit = (s, primary) => {
    if (!stopped) onSnapshot(s, primary)
  }
  const isStopped = () => stopped

  if (platform === "darwin") {
    startDarwin(emit, isStopped, intervalMs, (fn) => cleanups.push(fn))
  } else if (platform === "linux") {
    startLinux(emit, intervalMs, (fn) => cleanups.push(fn))
  } else {
    emit({ ...emptySnapshot("unsupported"), error: `Unsupported platform: ${platform}` }, false)
  }

  return () => {
    stopped = true
    for (const fn of cleanups) {
      try {
        fn()
      } catch {
        // best effort
      }
    }
  }
}

function startDarwin(
  emit: Emit,
  isStopped: () => boolean,
  intervalMs: number,
  addCleanup: (fn: () => void) => void,
) {
  let latest: Snapshot = emptySnapshot("macmon")
  const merge = (patch: Partial<Snapshot>, primary = false) => {
    latest = mergeSnapshot(latest, patch)
    emit(latest, primary)
  }

  // GPU memory/util from ioreg, refreshed alongside macmon (cheap enough at 1-2s).
  // When macmon is spawned its windowed GPU ratio wins; ioreg only adds GPU memory.
  let macmonSpawned = false
  let gpuBusy = false
  const pollGpu = () => {
    if (gpuBusy) return
    gpuBusy = true
    const ioreg = executable("ioreg", ["/usr/bin", "/usr/sbin"])
    if (!ioreg) {
      gpuBusy = false
      return
    }
    execFileText(ioreg, ["-r", "-c", "IOAccelerator", "-d", "1"], 6000)
      .then((text) => {
        const patch = parseIoregGpu(text)
        if (macmonSpawned) delete patch.gpuPct
        merge(patch)
      })
      .catch(() => {})
      .finally(() => {
        gpuBusy = false
      })
  }

  // Top processes (panel only), refreshed slower than headline metrics.
  const psBin = executable("ps", ["/bin", "/usr/bin"])
  if (psBin) {
    const pollPs = () => {
      execFileText(psBin, ["-Ao", "pid=,pcpu=,pmem=,comm="], 4000)
        .then((text) => merge({ topProcesses: parsePsTop(text) }))
        .catch(() => {})
    }
    pollPs()
    const t = setInterval(pollPs, Math.max(intervalMs * 3, 4000))
    addCleanup(() => clearInterval(t))
  }

  // CPU model string once.
  const sysctlBin = executable("sysctl", ["/usr/sbin"])
  if (sysctlBin) {
    execFileText(sysctlBin, ["-n", "machdep.cpu.brand_string"], 3000)
      .then((text) => merge({ cpuModel: text.trim() || undefined }))
      .catch(() => {})
  }

  // Fallback must start at most once, and never after stop: cleanup kills
  // macmon, whose exit event would otherwise register a polling interval
  // after the cleanup loop has already run (leaked forever in the host).
  let fallbackStarted = false
  const startFallbackOnce = () => {
    if (fallbackStarted || isStopped()) return
    fallbackStarted = true
    // Drop stale macmon fields (temps/fans/power) so fallback doesn't present
    // them as current; keep identity/process data that fallback also refreshes.
    latest = {
      ...emptySnapshot("top/vm_stat"),
      cpuModel: latest.cpuModel,
      topProcesses: latest.topProcesses,
    }
    macmonSpawned = false
    startFallback()
  }

  const macmon = executable("macmon")
  if (macmon) {
    macmonSpawned = true
    const child = spawn(macmon, ["pipe", "-i", String(intervalMs)], { stdio: ["ignore", "pipe", "pipe"] })
    addCleanup(() => {
      // Detach before killing so our own kill doesn't trigger fallback.
      child.removeAllListeners("exit")
      child.removeAllListeners("error")
      try {
        child.kill()
      } catch {}
    })
    let buf = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString()
      let idx: number
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (!line) continue
        const parsed = parseMacmonLine(line)
        if (parsed) merge(parsed, true)
      }
    })
    child.stderr?.on("data", () => {})
    child.on("error", startFallbackOnce)
    child.on("exit", startFallbackOnce)
    pollGpu()
    const t = setInterval(pollGpu, Math.max(intervalMs, 2000))
    addCleanup(() => clearInterval(t))
    return
  }

  startFallbackOnce()

  function startFallback() {
    // No macmon: top(2 samplesurvives boot-average trap) + vm_stat + ioreg.
    let busy = false
    let pageSize = 16384
    let total: number | undefined
    const tick = async () => {
      if (busy) return
      busy = true
      try {
        const topBin = executable("top", ["/usr/bin"])
        const vmBin = executable("vm_stat", ["/usr/bin"])
        const [topOut, vmOut, infoOut] = await Promise.allSettled([
          topBin ? execFileText(topBin, ["-l", "2", "-n", "0", "-stats", "cpu,mem"], 8000) : Promise.reject(new Error("no top")),
          vmBin ? execFileText(vmBin, [], 3000) : Promise.reject(new Error("no vm_stat")),
          sysctlBin ? execFileText(sysctlBin, ["-n", "hw.pagesize", "hw.memsize"], 3000) : Promise.reject(new Error("no sysctl")),
        ])
        if (infoOut.status === "fulfilled") {
          const [p, t2] = infoOut.value.trim().split("\n").map(Number)
          if (Number.isFinite(p) && p > 0) pageSize = p
          if (Number.isFinite(t2) && t2 > 0) total = t2
        }
        let patch: Partial<Snapshot> = { source: "top/vm_stat" }
        if (topOut.status === "fulfilled") patch = { ...patch, ...parseTop(topOut.value) }
        if (vmOut.status === "fulfilled") {
          const vm = parseVmStat(vmOut.value, pageSize, total)
          // top's PhysMem total is coarse; vm_stat's is exact when known.
          patch = { ...patch, ...vm, memUsedBytes: vm.memUsedBytes ?? patch.memUsedBytes }
        }
        if (Object.keys(patch).length <= 1) {
          merge({ ...latest, source: "fallback", error: "No metrics source available (install macmon: brew install macmon)" })
        } else {
          merge(patch, true)
        }
        pollGpu()
      } catch {
        merge({ error: "Metrics poll failed" })
      } finally {
        busy = false
      }
    }
    void tick()
    const t = setInterval(() => void tick(), Math.max(intervalMs, 4000))
    addCleanup(() => clearInterval(t))
  }
}

function startLinux(emit: Emit, intervalMs: number, addCleanup: (fn: () => void) => void) {
  let latest: Snapshot = emptySnapshot("procfs")
  let prevStat: ReturnType<typeof parseProcStat>
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      const patch: Partial<Snapshot> = { source: "procfs" }
      try {
        const stat = parseProcStat(readFileSync("/proc/stat", "utf8"))
        if (stat) {
          if (prevStat) {
            const pct = cpuPctFromProcStat(prevStat, stat)
            if (pct !== undefined) patch.cpuPct = pct
          }
          prevStat = stat
        }
      } catch {}
      try {
        Object.assign(patch, parseMeminfo(readFileSync("/proc/meminfo", "utf8")))
      } catch {}
      // Temps: first coretemp/hwmon temp input (best effort).
      try {
        const hwmonRoot = "/sys/class/hwmon"
        for (const d of readdirSync(hwmonRoot)) {
          try {
            const name = readFileSync(join(hwmonRoot, d, "name"), "utf8").trim()
            if (!/coretemp|k10temp|zenpower|cpu_thermal/i.test(name)) continue
            const t = Number(readFileSync(join(hwmonRoot, d, "temp1_input"), "utf8").trim())
            if (Number.isFinite(t) && t > 0) {
              patch.cpuTempC = t / 1000
              break
            }
          } catch {}
        }
      } catch {}
      try {
        const psBin = executable("ps")
        if (psBin) {
          const psOut = await execFileText(psBin, ["-Ao", "pid=,pcpu=,pmem=,comm="], 4000)
          patch.topProcesses = parsePsTop(psOut)
        }
      } catch {}
      const smi = executable("nvidia-smi")
      if (smi) {
        try {
          const out = await execFileText(
            smi,
            ["--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],
            4000,
          )
          const gpuPatch = parseNvidiaSmi(out)
          delete gpuPatch.source // keep "procfs" as the snapshot source
          Object.assign(patch, gpuPatch)
        } catch {}
      }
      latest = mergeSnapshot(latest, patch)
      emit(latest, true)
    } finally {
      busy = false
    }
  }
  void tick()
  const t = setInterval(() => void tick(), intervalMs)
  addCleanup(() => clearInterval(t))
}
