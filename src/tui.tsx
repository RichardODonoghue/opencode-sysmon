import { Plugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { usePlugin } from "@opencode/plugin/tui"
import { Show, For } from "solid-js"
import {
  bar,
  formatBytes,
  formatPct,
  formatTemp,
  pctOf,
  severityColor,
  sparkline,
  tempColor,
  type Snapshot,
} from "./metrics.ts"
import { startPolling } from "./poller.ts"

const PANEL = "opencode-sysmon.monitor"
const STATE_KEY = "opencode-sysmon.state"
const SETTINGS_KEY = "opencode-sysmon.settings"
const HISTORY = 48

interface State {
  snap: Snapshot | null
  cpu: number[]
  mem: number[]
  gpu: number[]
}

interface Settings {
  enabled: boolean
}

const initialState = (): State => ({ snap: null, cpu: [], mem: [], gpu: [] })

function useState() {
  const ctx = usePlugin()
  const [state] = ctx.storage.memory<State>(STATE_KEY, { initial: initialState() })
  return state
}

function useSettings() {
  const ctx = usePlugin()
  const [settings] = ctx.storage.store<Settings>(SETTINGS_KEY, { initial: { enabled: true } })
  return settings
}

function pushHist(draft: State, snap: Snapshot) {
  const push = (arr: number[], v: number | undefined) => {
    if (v === undefined || !Number.isFinite(v)) return
    arr.push(v)
    if (arr.length > HISTORY) arr.splice(0, arr.length - HISTORY)
  }
  push(draft.cpu, snap.cpuPct)
  push(draft.mem, pctOf(snap.memUsedBytes, snap.memTotalBytes))
  push(draft.gpu, snap.gpuPct)
}

// ---------- shared bits ----------

function MetricRow(props: {
  label: string
  value: string
  pct?: number
  hist: readonly number[]
  sparkWidth: number
  temp?: string
  tempC?: number
}) {
  const ctx = usePlugin()
  return (
    <box flexDirection="row">
      <text fg="#7a7f8a">{props.label.padEnd(5)}</text>
      <text fg={ctx.theme.text.base}>{props.value.padEnd(13)}</text>
      <text fg={severityColor(props.pct)}>{sparkline(props.hist, props.sparkWidth)}</text>
      <Show when={props.temp}>
        <text fg={tempColor(props.tempC)}> {props.temp!.padStart(5)}</text>
      </Show>
    </box>
  )
}

// ---------- sidebar ----------

export function Sidebar() {
  const ctx = usePlugin()
  const state = useState()
  const settings = useSettings()
  return (
    <Show when={settings.enabled}>
      {/* No paddingLeft: host sidebar already indents built-in sections; match it. */}
      <box flexDirection="column" paddingTop={1}>
        <box flexDirection="row">
          <text fg={severityColor(60)}>▲ </text>
          <text fg="#7a7f8a">SYSTEM</text>
          <Show when={state.snap?.cpuModel}>
            <text fg="#565b64"> · {state.snap?.cpuModel}</text>
          </Show>
        </box>
        <Show
          when={state.snap}
          fallback={<text fg="#7a7f8a">sampling…</text>}
        >
          <MetricRow
            label="CPU"
            value={formatPct(state.snap?.cpuPct)}
            pct={state.snap?.cpuPct}
            hist={state.cpu}
            sparkWidth={12}
            temp={formatTemp(state.snap?.cpuTempC)}
            tempC={state.snap?.cpuTempC}
          />
          <MetricRow
            label="MEM"
            value={`${formatBytes(state.snap?.memUsedBytes)}/${formatBytes(state.snap?.memTotalBytes)}`}
            pct={pctOf(state.snap?.memUsedBytes, state.snap?.memTotalBytes)}
            hist={state.mem}
            sparkWidth={12}
          />
          <MetricRow
            label="GPU"
            value={formatPct(state.snap?.gpuPct)}
            pct={state.snap?.gpuPct}
            hist={state.gpu}
            sparkWidth={12}
            temp={formatTemp(state.snap?.gpuTempC)}
            tempC={state.snap?.gpuTempC}
          />
          <box flexDirection="row">
            <text fg="#7a7f8a">{"GMEM".padEnd(5)}</text>
            <text fg={ctx.theme.text.base}>
              {state.snap?.gpuMemUsedBytes === undefined
                ? "--"
                : state.snap?.gpuMemTotalBytes === undefined
                  ? formatBytes(state.snap?.gpuMemUsedBytes)
                  : `${formatBytes(state.snap?.gpuMemUsedBytes)}/${formatBytes(state.snap?.gpuMemTotalBytes)}`}
            </text>
            <Show when={state.snap?.gpuMemTotalBytes !== undefined}>
              <text fg={severityColor(pctOf(state.snap?.gpuMemUsedBytes, state.snap?.gpuMemTotalBytes))}>
                {" "}
                {bar(pctOf(state.snap?.gpuMemUsedBytes, state.snap?.gpuMemTotalBytes), 8)}
              </text>
            </Show>
          </box>
          <Show when={state.snap?.fans?.length}>
            <box flexDirection="row">
              <text fg="#7a7f8a">{"FAN".padEnd(5)}</text>
              <text fg={ctx.theme.text.base}>
                {(state.snap?.fans ?? []).map((f) => `${Math.round(f.rpm)}rpm`).join(" ")}
              </text>
            </box>
          </Show>
          <Show when={state.snap?.error}>
            <text fg="#ff5f56">{state.snap?.error}</text>
          </Show>
        </Show>
      </box>
    </Show>
  )
}

// ---------- full panel (session.panel) ----------

function BigMetric(props: {
  label: string
  value: string
  pct?: number
  hist: readonly number[]
  width: number
}) {
  const ctx = usePlugin()
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg="#7a7f8a">{props.label.padEnd(6)}</text>
        <text fg={severityColor(props.pct)}>{bar(props.pct, 16)}</text>
        <text fg={ctx.theme.text.base}> {props.value.padEnd(14)}</text>
        <text fg={severityColor(props.pct)}>{sparkline(props.hist, Math.max(10, props.width - 45))}</text>
      </box>
    </box>
  )
}

export function PanelView(props: { panel: PanelInput }) {
  const ctx = usePlugin()
  const state = useState()
  ctx.keymap.layer(() => ({
    commands: [
      {
        id: "opencode-sysmon.panel.fullscreen",
        title: "SysMon: Toggle fullscreen",
        bind: "f",
        run: () => props.panel.toggleFullscreen(),
      },
      {
        id: "opencode-sysmon.panel.close",
        title: "SysMon: Close monitor",
        bind: "q",
        run: () => props.panel.close(),
      },
    ],
  }))
  const w = () => Math.max(40, props.panel.width || 80)
  return (
    <box flexDirection="column" paddingLeft={2} paddingTop={1} paddingRight={2}>
      <box flexDirection="row">
        <text fg={severityColor(60)}>▲ </text>
        <text fg={ctx.theme.text.base}>SYSTEM MONITOR</text>
        <Show when={state.snap?.cpuModel}>
          <text fg="#7a7f8a"> · {state.snap?.cpuModel}</text>
        </Show>
      </box>
      <text fg="#3a3f47">{"─".repeat(Math.max(20, w() - 4))}</text>
      <Show when={state.snap} fallback={<text fg="#7a7f8a">sampling…</text>}>
        <BigMetric label="CPU" value={formatPct(state.snap?.cpuPct)} pct={state.snap?.cpuPct} hist={state.cpu} width={w()} />
        <BigMetric
          label="MEM"
          value={`${formatBytes(state.snap?.memUsedBytes)}/${formatBytes(state.snap?.memTotalBytes)}`}
          pct={pctOf(state.snap?.memUsedBytes, state.snap?.memTotalBytes)}
          hist={state.mem}
          width={w()}
        />
        <BigMetric label="GPU" value={formatPct(state.snap?.gpuPct)} pct={state.snap?.gpuPct} hist={state.gpu} width={w()} />
        <box flexDirection="row">
          <text fg="#7a7f8a">{"GMEM".padEnd(6)}</text>
          <text fg={ctx.theme.text.base}>
            {state.snap?.gpuMemUsedBytes === undefined
              ? "--"
              : state.snap?.gpuMemTotalBytes === undefined
                ? `${formatBytes(state.snap?.gpuMemUsedBytes)} (shared)`
                : `${formatBytes(state.snap?.gpuMemUsedBytes)}/${formatBytes(state.snap?.gpuMemTotalBytes)}`}
          </text>
        </box>
        <box flexDirection="row">
          <text fg="#7a7f8a">{"TEMP".padEnd(6)}</text>
          <text fg={tempColor(state.snap?.cpuTempC)}>CPU {formatTemp(state.snap?.cpuTempC)}</text>
          <text fg={tempColor(state.snap?.gpuTempC)}>  GPU {formatTemp(state.snap?.gpuTempC)}</text>
        </box>
        <box flexDirection="row">
          <text fg="#7a7f8a">{"PWR".padEnd(6)}</text>
          <text fg={ctx.theme.text.base}>
            {[
              state.snap?.cpuPowerW !== undefined ? `CPU ${state.snap.cpuPowerW.toFixed(1)}W` : undefined,
              state.snap?.gpuPowerW !== undefined ? `GPU ${state.snap.gpuPowerW.toFixed(1)}W` : undefined,
              state.snap?.sysPowerW !== undefined ? `SYS ${state.snap.sysPowerW.toFixed(1)}W` : undefined,
            ]
              .filter(Boolean)
              .join("  ") || "--"}
          </text>
        </box>
        <Show when={state.snap?.fans?.length}>
          <box flexDirection="row">
            <text fg="#7a7f8a">{"FAN".padEnd(6)}</text>
            <text fg={ctx.theme.text.base}>
              {(state.snap?.fans ?? []).map((f) => `${f.name} ${Math.round(f.rpm)}rpm`).join("  ")}
            </text>
          </box>
        </Show>
        <Show when={state.snap?.swapTotalBytes !== undefined && (state.snap?.swapTotalBytes ?? 0) > 0}>
          <box flexDirection="row">
            <text fg="#7a7f8a">{"SWAP".padEnd(6)}</text>
            <text fg={ctx.theme.text.base}>
              {formatBytes(state.snap?.swapUsedBytes)}/{formatBytes(state.snap?.swapTotalBytes)}
            </text>
          </box>
        </Show>
        <Show when={state.snap?.cores?.length}>
          <text fg={ctx.theme.text.base}> </text>
          <text fg="#7a7f8a">CORES (scaled %)</text>
          <For each={state.snap?.cores ?? []}>
            {(core) => (
              <box flexDirection="row">
                <text fg="#7a7f8a">{`${core.label}${core.id}`.padEnd(6)}</text>
                <text fg={severityColor(core.pct)}>{bar(core.pct, 14)}</text>
                <text fg={ctx.theme.text.base}> {formatPct(core.pct)}</text>
              </box>
            )}
          </For>
        </Show>
        <Show when={state.snap?.topProcesses?.length}>
          <text fg={ctx.theme.text.base}> </text>
          <text fg="#7a7f8a">TOP PROCESSES (cpu · mem)</text>
          <For each={state.snap?.topProcesses ?? []}>
            {(p) => (
              <box flexDirection="row">
                <text fg={ctx.theme.text.base}>{p.cmd.slice(0, 24).padEnd(26)}</text>
                <text fg={severityColor(p.cpuPct)}>{formatPct(p.cpuPct).padStart(5)}</text>
                <text fg="#7a7f8a"> · </text>
                <text fg={ctx.theme.text.base}>{`${p.memPct.toFixed(1)}%`.padStart(6)}</text>
                <text fg="#565b64">{`  #${p.pid}`}</text>
              </box>
            )}
          </For>
        </Show>
        <Show when={state.snap?.error}>
          <text fg="#ff5f56">{state.snap?.error}</text>
        </Show>
        <text fg="#565b64">via {state.snap?.source} · f fullscreen · q close</text>
      </Show>
    </box>
  )
}

// ---------- plugin ----------

export default Plugin.define({
  id: "opencode-sysmon",
  setup(context) {
    const intervalMs =
      typeof context.options.intervalMs === "number" ? context.options.intervalMs : 1500
    const [, updateState] = context.storage.memory<State>(STATE_KEY, { initial: initialState() })
    const [settings, updateSettings] = context.storage.store<Settings>(SETTINGS_KEY, {
      initial: { enabled: context.options.enabled !== false },
    })
    void settings

    const stopPolling = startPolling(
      (snap, primary) => {
        updateState((draft) => {
          draft.snap = snap
          // Auxiliary merges (ioreg/ps/sysctl) re-emit current values; only
          // primary samples advance the sparkline history.
          if (primary) pushHist(draft, snap)
        })
      },
      { intervalMs },
    )

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "opencode-sysmon.open",
          title: "SysMon: Open system monitor",
          group: "SysMon",
          palette: true,
          slash: { name: "sysmon" },
          run: () => {
            if (!context.ui.panel.open(PANEL, { presentation: "fullscreen" })) {
              context.ui.toast.show({
                message: "SysMon panel needs an open session",
                variant: "warning",
              })
            }
          },
        },
        {
          id: "opencode-sysmon.toggle",
          title: "SysMon: Toggle sidebar monitor",
          group: "SysMon",
          palette: true,
          slash: { name: "sysmon-toggle" },
          run: async () => {
            let next = true
            await updateSettings((draft) => {
              draft.enabled = !draft.enabled
              next = draft.enabled
            })
            context.ui.toast.show({ message: `SysMon sidebar ${next ? "shown" : "hidden"}` })
          },
        },
      ],
    }))

    const unSidebar = context.ui.slot({ append: "sidebar.content", render: () => <Sidebar /> })
    const unPanel = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === PANEL}>
          <PanelView panel={panel} />
        </Show>
      ),
    })

    return () => {
      stopPolling()
      unSidebar()
      unPanel()
    }
  },
})
