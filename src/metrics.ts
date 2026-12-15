// Pure parsing / formatting helpers for system metrics. No I/O: poller feeds
// raw command output in, components render snapshots out. Keeps parsers
// unit-testable against captured fixtures.

export interface FanInfo {
  name: string
  rpm: number
  maxRpm?: number
}

export interface CoreInfo {
  label: string
  id: number
  pct: number // 0-100
}

export interface ProcessInfo {
  pid: number
  cmd: string
  cpuPct: number
  memPct: number
}

export interface Snapshot {
  ts: number
  source: string
  cpuPct?: number // 0-100, busy fraction
  cpuScaledPct?: number // 0-100, freq-weighted (macmon)
  memUsedBytes?: number
  memTotalBytes?: number
  swapUsedBytes?: number
  swapTotalBytes?: number
  gpuPct?: number // 0-100
  gpuScaledPct?: number
  gpuMemUsedBytes?: number
  gpuMemTotalBytes?: number
  cpuTempC?: number
  gpuTempC?: number
  cpuPowerW?: number
  gpuPowerW?: number
  sysPowerW?: number
  fans: FanInfo[]
  cores: CoreInfo[]
  topProcesses: ProcessInfo[]
  cpuModel?: string
  error?: string
}

export function emptySnapshot(source: string): Snapshot {
  return { ts: Date.now(), source, fans: [], cores: [], topProcesses: [] }
}

/**
 * Merge `patch` into `base`, skipping undefined fields (except arrays when non-empty).
 * A prior error is cleared only by a patch carrying fresh headline metrics —
 * auxiliary merges (ps, ioreg memory, sysctl) must not clear it spuriously.
 */
export function mergeSnapshot(base: Snapshot, patch: Partial<Snapshot>): Snapshot {
  const out: Snapshot = { ...base, ts: patch.ts ?? Date.now() }
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined && !(Array.isArray(v) && v.length === 0)) {
      ;(out as unknown as Record<string, unknown>)[k] = v
    }
  }
  const hasFreshMetric =
    patch.cpuPct !== undefined || patch.memUsedBytes !== undefined || patch.gpuPct !== undefined
  if (patch.error === undefined && hasFreshMetric) delete out.error
  return out
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined
const ratioPct = (v: unknown): number | undefined => {
  const n = num(v)
  return n === undefined ? undefined : clamp(n * 100, 0, 100)
}

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

/** One JSON line from `macmon pipe` (Apple Silicon CPU/GPU/temp/fan/power). */
export function parseMacmonLine(line: string): Partial<Snapshot> | undefined {
  let j: any
  try {
    j = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!j || typeof j !== "object") return undefined
  const out: Partial<Snapshot> = { source: "macmon" }
  const cpu = ratioPct(j.cpu_active_ratio)
  if (cpu !== undefined) out.cpuPct = cpu
  const cpuScaled = ratioPct(j.cpu_scaled_ratio)
  if (cpuScaled !== undefined) out.cpuScaledPct = cpuScaled
  const gpu = ratioPct(j.gpu_active_ratio)
  if (gpu !== undefined) out.gpuPct = gpu
  const gpuScaled = ratioPct(j.gpu_scaled_ratio)
  if (gpuScaled !== undefined) out.gpuScaledPct = gpuScaled
  const mem = j.memory
  if (mem && typeof mem === "object") {
    if (num(mem.ram_usage) !== undefined) out.memUsedBytes = mem.ram_usage
    if (num(mem.ram_total) !== undefined) out.memTotalBytes = mem.ram_total
    if (num(mem.swap_usage) !== undefined) out.swapUsedBytes = mem.swap_usage
    if (num(mem.swap_total) !== undefined) out.swapTotalBytes = mem.swap_total
  }
  const temp = j.temp
  if (temp && typeof temp === "object") {
    if (num(temp.cpu_temp_avg) !== undefined) out.cpuTempC = temp.cpu_temp_avg
    if (num(temp.gpu_temp_avg) !== undefined) out.gpuTempC = temp.gpu_temp_avg
  }
  if (num(j.cpu_power) !== undefined) out.cpuPowerW = j.cpu_power
  if (num(j.gpu_power) !== undefined) out.gpuPowerW = j.gpu_power
  if (num(j.sys_power) !== undefined) out.sysPowerW = j.sys_power
  if (Array.isArray(j.fans) && j.fans.length) {
    out.fans = j.fans
      .filter((f: any) => f && num(f.rpm) !== undefined)
      .map((f: any) => ({ name: String(f.name ?? "fan"), rpm: f.rpm, maxRpm: num(f.max_rpm) }))
  }
  // Prefer the flat ecpu/pcpu arrays: cpu_tiers repeats per-cluster core_ids
  // (0-4 in both clusters), so assign global sequential ids in E-then-P order.
  const flat: CoreInfo[] = []
  const addCores = (arr: unknown, label: string) => {
    if (!Array.isArray(arr)) return
    for (const c of arr as any[]) {
      const pct = ratioPct(c?.scaled_ratio ?? c?.active_ratio)
      if (pct !== undefined) flat.push({ label, id: flat.length, pct })
    }
  }
  addCores(j.ecpu_cores, "E")
  addCores(j.pcpu_cores, "P")
  if (flat.length) {
    out.cores = flat
  } else if (Array.isArray(j.cpu_tiers) && j.cpu_tiers.length) {
    const cores: CoreInfo[] = []
    for (const tier of j.cpu_tiers) {
      if (!Array.isArray(tier?.cores)) continue
      for (const c of tier.cores) {
        const pct = ratioPct(c?.scaled_ratio ?? c?.active_ratio)
        if (pct !== undefined) cores.push({ label: String(tier.label ?? "?"), id: cores.length, pct })
      }
    }
    if (cores.length) out.cores = cores
  }
  return out
}

/** `ioreg -r -c IOAccelerator` PerformanceStatistics dict (Apple Silicon GPU). */
export function parseIoregGpu(text: string): Partial<Snapshot> {
  const out: Partial<Snapshot> = {}
  const grab = (key: string) => {
    const m = text.match(new RegExp(`"${key}"\\s*=\\s*"?([0-9]+)"?`))
    return m ? Number(m[1]) : undefined
  }
  const device = grab("Device Utilization %")
  if (device !== undefined) out.gpuPct = clamp(device, 0, 100)
  const inUse = grab("In use system memory")
  if (inUse !== undefined) out.gpuMemUsedBytes = inUse
  // No total: Apple Silicon GPU memory is unified/shared RAM, so the UI shows
  // used bytes without a fake capacity.
  return out
}

const UNIT = 1024
export function parseHumanBytes(s: string): number | undefined {
  const m = s.trim().match(/^([0-9]*\.?[0-9]+)\s*([KMGT])?i?B?$/i)
  if (!m) return undefined
  const n = Number(m[1])
  const u = (m[2] ?? "").toUpperCase()
  const mult = u === "K" ? UNIT : u === "M" ? UNIT ** 2 : u === "G" ? UNIT ** 3 : u === "T" ? UNIT ** 4 : 1
  return Math.round(n * mult)
}

/** macOS `top -l 2` output: use the LAST CPU/PhysMem sample (since-boot first sample lies). */
export function parseTop(text: string): Partial<Snapshot> {
  const out: Partial<Snapshot> = {}
  const cpuLines = [...text.matchAll(/CPU usage:\s*([0-9.]+)% user,\s*([0-9.]+)% sys,\s*([0-9.]+)% idle/g)]
  const lastCpu = cpuLines.at(-1)
  if (lastCpu) out.cpuPct = clamp(100 - Number(lastCpu[3]), 0, 100)
  const phys = [...text.matchAll(/PhysMem:\s*([0-9.]+[KMGT]) used.*?,\s*([0-9.]+[KMGT]) unused/g)]
  const lastPhys = phys.at(-1)
  if (lastPhys) {
    const used = parseHumanBytes(lastPhys[1])
    const free = parseHumanBytes(lastPhys[2])
    if (used !== undefined) out.memUsedBytes = used
    if (used !== undefined && free !== undefined) out.memTotalBytes = used + free
  }
  const load = [...text.matchAll(/Load Avg:\s*([0-9.]+),\s*([0-9.]+),\s*([0-9.]+)/g)].at(-1)
  if (load) out.source = `top (load ${load[1]})`
  return out
}

/** macOS `vm_stat` + page size + total bytes. */
export function parseVmStat(
  text: string,
  pageSize: number,
  totalBytes?: number,
): Partial<Snapshot> {
  const out: Partial<Snapshot> = {}
  const pages = (label: string) => {
    const m = text.match(new RegExp(`^${label}:\\s+([0-9]+)\\.?\\s*$`, "m"))
    return m ? Number(m[1]) : undefined
  }
  const free = pages("Pages free")
  const spec = pages("Pages speculative") ?? 0
  const inactive = pages("Pages inactive")
  const active = pages("Pages active")
  const wired = pages("Pages wired down")
  const compressor = pages("Pages occupied by compressor")
  if (free !== undefined && pageSize > 0) {
    // Used ≈ active + wired + compressor, excluding free/speculative and the
    // inactive file cache (reclaimable) — aligns with Activity Monitor and
    // macmon's ram_usage rather than top's PhysMem (which counts inactive).
    const usedFromParts =
      active !== undefined && wired !== undefined
        ? (active + wired + (compressor ?? 0)) * pageSize
        : undefined
    if (totalBytes) {
      out.memTotalBytes = totalBytes
      out.memUsedBytes =
        usedFromParts ??
        Math.max(0, totalBytes - (free + spec + (inactive ?? 0)) * pageSize)
    } else if (usedFromParts !== undefined) {
      out.memUsedBytes = usedFromParts
      if (inactive !== undefined) out.memTotalBytes = usedFromParts + (free + spec + inactive) * pageSize
    }
  }
  return out
}

/** `nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits` */
export function parseNvidiaSmi(text: string): Partial<Snapshot> {
  const line = text.trim().split("\n").map((l) => l.trim()).filter(Boolean)[0]
  if (!line) return {}
  const parts = line.split(",").map((p) => p.trim())
  const out: Partial<Snapshot> = { source: "nvidia-smi" }
  const n = (i: number) => {
    if (!parts[i] || parts[i] === "N/A") return undefined
    const v = Number(parts[i])
    return Number.isFinite(v) ? v : undefined
  }
  if (n(0) !== undefined) out.gpuPct = clamp(n(0)!, 0, 100)
  if (n(1) !== undefined) out.gpuMemUsedBytes = n(1)! * UNIT * UNIT
  if (n(2) !== undefined) out.gpuMemTotalBytes = n(2)! * UNIT * UNIT
  if (n(3) !== undefined) out.gpuTempC = n(3)
  return out
}

/** Linux `/proc/stat` first line → jiffies buckets for diff-based CPU %. */
export function parseProcStat(text: string): { idleAll: number; total: number } | undefined {
  const line = text.split("\n").find((l) => l.startsWith("cpu "))
  if (!line) return undefined
  const v = line.trim().split(/\s+/).slice(1).map(Number)
  if (v.some((n) => !Number.isFinite(n))) return undefined
  const idleAll = (v[3] ?? 0) + (v[4] ?? 0)
  return { idleAll, total: v.reduce((a, b) => a + b, 0) }
}

export function cpuPctFromProcStat(
  prev: { idleAll: number; total: number },
  cur: { idleAll: number; total: number },
): number | undefined {
  const dTotal = cur.total - prev.total
  const dIdle = cur.idleAll - prev.idleAll
  if (dTotal <= 0) return undefined
  return clamp((1 - dIdle / dTotal) * 100, 0, 100)
}

/** Linux `/proc/meminfo` (kB values). */
export function parseMeminfo(text: string): Partial<Snapshot> {
  const out: Partial<Snapshot> = {}
  const get = (key: string) => {
    const m = text.match(new RegExp(`^${key}:\\s+([0-9]+)`, "m"))
    return m ? Number(m[1]) * UNIT : undefined
  }
  const total = get("MemTotal")
  const avail = get("MemAvailable")
  if (total !== undefined) out.memTotalBytes = total
  if (total !== undefined && avail !== undefined) out.memUsedBytes = total - avail
  const swapTotal = get("SwapTotal")
  const swapFree = get("SwapFree")
  if (swapTotal !== undefined) out.swapTotalBytes = swapTotal
  if (swapTotal !== undefined && swapFree !== undefined) out.swapUsedBytes = swapTotal - swapFree
  return out
}

/** `ps -Ao pid=,pcpu=,pmem=,comm=` output, top `limit` by CPU. */
export function parsePsTop(text: string, limit = 6): ProcessInfo[] {
  const out: ProcessInfo[] = []
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+([0-9.]+)\s+([0-9.]+)\s+(.+)$/)
    if (!m) continue
    const cmd = m[4].trim().split("/").pop() ?? m[4].trim()
    out.push({ pid: Number(m[1]), cpuPct: Number(m[2]), memPct: Number(m[3]), cmd })
  }
  return out.sort((a, b) => b.cpuPct - a.cpuPct).slice(0, limit)
}

// ---------- formatting ----------

export function formatBytes(bytes: number | undefined, digits = 1): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return "--"
  if (bytes < UNIT) return `${bytes}B`
  const units = ["K", "M", "G", "T"]
  let v = bytes / UNIT
  let i = 0
  while (v >= UNIT && i < units.length - 1) {
    v /= UNIT
    i++
  }
  return `${v.toFixed(digits)}${units[i]}`
}

export function formatPct(pct: number | undefined, digits = 0): string {
  if (pct === undefined || !Number.isFinite(pct)) return "--%"
  return `${pct.toFixed(digits)}%`
}

export function formatTemp(c: number | undefined): string {
  if (c === undefined || !Number.isFinite(c)) return "--°"
  return `${Math.round(c)}°C`
}

export function pctOf(used: number | undefined, total: number | undefined): number | undefined {
  if (used === undefined || total === undefined || total <= 0) return undefined
  return clamp((used / total) * 100, 0, 100)
}

/** block bar: filled blocks + remainder. */
export function bar(pct: number | undefined, width: number): string {
  if (pct === undefined || !Number.isFinite(pct) || width <= 0) return "░".repeat(Math.max(0, width))
  const filled = Math.round((clamp(pct, 0, 100) / 100) * width)
  return "█".repeat(filled) + "░".repeat(Math.max(0, width - filled))
}

const SPARK = "▁▂▃▄▅▆▇█"
/** Sparkline for last `width` values, scaled 0..max (default 100). */
export function sparkline(values: readonly number[], width: number, max = 100): string {
  if (width <= 0) return ""
  const slice = values.slice(-width)
  const pad = width - slice.length
  let out = "▁".repeat(Math.max(0, pad))
  for (const v of slice) {
    const idx = Math.round((clamp(v, 0, max) / max) * (SPARK.length - 1))
    out += SPARK[idx]
  }
  return out
}

/** Severity colour hex for a 0-100 utilisation. */
export function severityColor(pct: number | undefined): string {
  if (pct === undefined) return "#888888"
  if (pct >= 90) return "#ff5f56"
  if (pct >= 75) return "#ffb84d"
  if (pct >= 50) return "#d6de8d"
  return "#7bd88a"
}

export function tempColor(c: number | undefined): string {
  if (c === undefined) return "#888888"
  if (c >= 90) return "#ff5f56"
  if (c >= 80) return "#ffb84d"
  if (c >= 65) return "#d6de8d"
  return "#7bd88a"
}
