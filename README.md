# opencode-sysmon

System monitor for the OpenCode 2.0 TUI: CPU, memory, GPU, GPU memory and
temperatures in the session sidebar, plus a full-screen panel (`/sysmon`)
with headline bars and sparklines, per-core usage, power, fans, swap and
top processes.

```
▲ SYSTEM · Apple M5 Pro
CPU  25%          ▃▃▂▂▃▃▃▃▃▄▄▃  72°C
MEM  42.3G/48.0G  ▇▇▇▇▇▇▇▇▇▇▇▇
GPU  67%          ▆▆▆▆▆▆▅▆▆▆▆▆  71°C
GMEM 10.6G
FAN  3177rpm 3433rpm
```

## Data sources

| Platform | CPU % | Memory | GPU % / mem | Temps |
|---|---|---|---|---|
| macOS (Apple Silicon) | `macmon pipe` | macmon / `vm_stat` | macmon / `ioreg -c IOAccelerator` | macmon (`brew install macmon`) |
| macOS (no macmon) | `top -l 2` (last sample) | `vm_stat` + `sysctl` | `ioreg` | `--` (install macmon for temperatures) |
| Linux | `/proc/stat` diff | `/proc/meminfo` | `nvidia-smi` if present | hwmon `temp1_input` if present |

On Apple Silicon, [`macmon`](https://github.com/vigoux/macmon) reads the
IOReport sensors and emits one JSON line per sample over a pipe (no sudo):
CPU/GPU utilisation, temperatures, fans, power and memory. GPU memory
there is unified/shared, so the UI shows in-use GPU memory from `ioreg`
without inventing a capacity. Top processes come from
`ps -Ao pid=,pcpu=,pmem=,comm=`.

## Install

This is a TUI-only plugin. Add the package (path or npm name) to the
`plugins` array in `~/.config/opencode/cli.json`:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-sysmon"]
}
```

On macOS install the sensor source:

```sh
brew install macmon
```

Options can be passed with the object form in `cli.json`:

```jsonc
{
  "plugins": [
    { "package": "/absolute/path/to/opencode-sysmon",
      "options": { "intervalMs": 1500, "enabled": true } }
  ]
}
```

## Usage

- Sidebar: appears automatically in session view (`sidebar.content` slot).
- `/sysmon` — open the full-screen monitor panel (`f` toggles fullscreen,
  `q` closes).
- `/sysmon-toggle` — show/hide the sidebar widget (persisted via plugin
  storage). Also in the command palette (`Ctrl+P`).

## Develop

```sh
bun install
bun test          # parser/formatting unit tests (captured fixtures)
bunx tsc --noEmit
```

Layout: `src/tui.tsx` (sidebar + panel components, commands),
`src/poller.ts` (spawns macmon/ioreg/top/ps, merges snapshots),
`src/metrics.ts` (pure parsers + formatting, no I/O).
