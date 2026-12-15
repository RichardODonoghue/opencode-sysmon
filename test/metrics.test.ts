import { describe, expect, test } from "bun:test"
import {
  bar,
  cpuPctFromProcStat,
  emptySnapshot,
  formatBytes,
  mergeSnapshot,
  parseIoregGpu,
  parseMacmonLine,
  parseMeminfo,
  parseNvidiaSmi,
  parseProcStat,
  parsePsTop,
  parseTop,
  parseVmStat,
  sparkline,
} from "../src/metrics.ts"
import { startPolling } from "../src/poller.ts"

// Trimmed real captures from an Apple M5 Pro (macOS) + synthetic Linux samples.
const MACMON_LINE = JSON.stringify({
  cpu_active_ratio: 0.32,
  cpu_scaled_ratio: 0.25,
  cpu_power: 8.7,
  gpu_active_ratio: 0.79,
  gpu_scaled_ratio: 0.66,
  gpu_power: 5.8,
  sys_power: 32.2,
  memory: { ram_total: 51539607552, ram_usage: 45238992896, swap_total: 21474836480, swap_usage: 20221591552 },
  temp: { cpu_temp_avg: 69.2, gpu_temp_avg: 69.0 },
  fans: [
    { name: "fan0", rpm: 2757, max_rpm: 7826 },
    { name: "fan1", rpm: 2973, max_rpm: 7826 },
  ],
  ecpu_cores: [{ core_id: 0, scaled_ratio: 0.5, active_ratio: 0.6 }],
  pcpu_cores: [{ core_id: 0, scaled_ratio: 0.2, active_ratio: 0.3 }],
})

describe("parseMacmonLine", () => {
  test("ratios become pct, temps/fans/power/mem parsed", () => {
    const s = parseMacmonLine(MACMON_LINE)!
    expect(s.cpuPct).toBeCloseTo(32)
    expect(s.gpuPct).toBeCloseTo(79)
    expect(s.cpuTempC).toBeCloseTo(69.2)
    expect(s.gpuTempC).toBeCloseTo(69.0)
    expect(s.memTotalBytes).toBe(51539607552)
    expect(s.memUsedBytes).toBe(45238992896)
    expect(s.fans).toHaveLength(2)
    expect(s.fans?.[0].rpm).toBe(2757)
    expect(s.cores).toHaveLength(2)
    expect(s.cores?.[0]).toMatchObject({ label: "E", id: 0, pct: 50 })
    expect(s.cores?.[1]).toMatchObject({ label: "P", id: 1, pct: 20 })
  })
  test("garbage line -> undefined", () => {
    expect(parseMacmonLine("not json")).toBeUndefined()
    expect(parseMacmonLine("")).toBeUndefined()
  })
})

describe("parseIoregGpu", () => {
  test("util + in-use memory", () => {
    const s = parseIoregGpu(
      `"PerformanceStatistics" = {"In use system memory"=11665784832,"Alloc system memory"=40275869696,"Device Utilization %"=77}`,
    )
    expect(s.gpuPct).toBe(77)
    expect(s.gpuMemUsedBytes).toBe(11665784832)
  })
})

describe("parseTop", () => {
  test("uses last sample, not since-boot first", () => {
    const text = [
      "CPU usage: 50.0% user, 50.0% sys, 0.0% idle",
      "PhysMem: 40G used (1G wired), 4G unused.",
      "CPU usage: 8.55% user, 10.18% sys, 81.25% idle",
      "Load Avg: 3.35, 3.20, 3.36",
      "PhysMem: 47G used (15G wired, 19G compressor), 144M unused.",
    ].join("\n")
    const s = parseTop(text)
    expect(s.cpuPct).toBeCloseTo(18.75)
    expect(s.memUsedBytes).toBe(47 * 1024 ** 3)
    expect(s.memTotalBytes).toBe(47 * 1024 ** 3 + 144 * 1024 ** 2)
  })
})

describe("parseVmStat", () => {
  const text = [
    "Pages free: 100.",
    "Pages speculative: 50.",
    "Pages active: 900.",
    "Pages inactive: 800.",
    "Pages wired down: 200.",
    "Pages occupied by compressor: 300.",
  ].join("\n")
  test("used = active + wired + compressor (inactive cache excluded), with total", () => {
    const s = parseVmStat(text, 16384, (100 + 50 + 900 + 800 + 200 + 300) * 16384)
    expect(s.memTotalBytes).toBe(2350 * 16384)
    expect(s.memUsedBytes).toBe((900 + 200 + 300) * 16384)
  })
  test("without total, total is reconstructed from parts", () => {
    const s = parseVmStat(text, 16384)
    expect(s.memUsedBytes).toBe(1400 * 16384)
    expect(s.memTotalBytes).toBe(2350 * 16384)
  })
})

describe("mergeSnapshot", () => {
  test("auxiliary patch does not clear a prior error", () => {
    const base = { ...emptySnapshot("fallback"), error: "no source" }
    const out = mergeSnapshot(base, { topProcesses: [{ pid: 1, cmd: "x", cpuPct: 1, memPct: 1 }] })
    expect(out.error).toBe("no source")
    expect(out.topProcesses).toHaveLength(1)
  })
  test("fresh headline metric clears prior error", () => {
    const base = { ...emptySnapshot("fallback"), error: "no source" }
    expect(mergeSnapshot(base, { cpuPct: 10 }).error).toBeUndefined()
  })
  test("empty arrays do not overwrite existing arrays; undefined fields skipped", () => {
    const base = { ...emptySnapshot("macmon"), fans: [{ name: "fan0", rpm: 1000 }] }
    const out = mergeSnapshot(base, { fans: [], cpuTempC: undefined })
    expect(out.fans).toHaveLength(1)
    expect(out.cpuTempC).toBeUndefined()
  })
})

describe("startPolling (unsupported platform)", () => {
  test("emits one non-primary error snapshot; stop is idempotent", () => {
    const seen: Array<{ source: string; primary: boolean; error?: string }> = []
    const stop = startPolling((snap, primary) => seen.push({ source: snap.source, primary, error: snap.error }), {
      platform: "unsupported-test",
    })
    stop()
    stop()
    expect(seen).toHaveLength(1)
    expect(seen[0].primary).toBe(false)
    expect(seen[0].error).toContain("Unsupported platform")
  })
})

describe("linux parsers", () => {
  test("nvidia-smi csv", () => {
    const s = parseNvidiaSmi("42, 6144, 12288, 71")
    expect(s.gpuPct).toBe(42)
    expect(s.gpuMemUsedBytes).toBe(6144 * 1024 * 1024)
    expect(s.gpuMemTotalBytes).toBe(12288 * 1024 * 1024)
    expect(s.gpuTempC).toBe(71)
  })
  test("nvidia-smi non-numeric fields become undefined, never NaN", () => {
    const s = parseNvidiaSmi("foo, N/A, bar, baz")
    expect(s.gpuPct).toBeUndefined()
    expect(s.gpuMemUsedBytes).toBeUndefined()
    expect(s.gpuTempC).toBeUndefined()
  })
  test("/proc/stat diff", () => {
    const a = parseProcStat("cpu  100 0 100 800 0 0 0 0 0 0")!
    const b = parseProcStat("cpu  200 0 200 900 0 0 0 0 0 0")!
    expect(cpuPctFromProcStat(a, b)).toBeCloseTo((1 - 100 / 300) * 100)
  })
  test("meminfo kB -> bytes, used = total - available", () => {
    const s = parseMeminfo("MemTotal:       16384000 kB\nMemAvailable:    8192000 kB\nSwapTotal:       2097152 kB\nSwapFree:        1048576 kB")
    expect(s.memTotalBytes).toBe(16384000 * 1024)
    expect(s.memUsedBytes).toBe((16384000 - 8192000) * 1024)
    expect(s.swapUsedBytes).toBe(1048576 * 1024)
  })
})

describe("parsePsTop", () => {
  test("sorts by cpu, basename cmd, respects limit", () => {
    const text = ["  101  12.5  3.2 /usr/bin/foo", "  102  99.0  1.0 bar", "  103  50.0  2.0 /opt/baz"].join("\n")
    const ps = parsePsTop(text, 2)
    expect(ps).toHaveLength(2)
    expect(ps[0]).toMatchObject({ pid: 102, cmd: "bar", cpuPct: 99 })
    expect(ps[1].cmd).toBe("baz")
  })
})

describe("formatting", () => {
  test("bytes/pct/bar/sparkline", () => {
    expect(formatBytes(51539607552)).toBe("48.0G")
    expect(formatBytes(undefined)).toBe("--")
    expect(bar(50, 4)).toBe("██░░")
    expect(bar(undefined, 3)).toBe("░░░")
    expect(sparkline([0, 50, 100], 3)).toBe("▁▅█")
    expect(sparkline([100], 3)).toBe("▁▁█")
    expect(sparkline([], 0)).toBe("")
  })
})
