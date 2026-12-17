# Paseo Token Analyst

Track turn speed, prompt caching and context usage in Paseo.
The profiler shows where tokens go and flags repeated work across Codex, Claude,
Grok, Devin, Antigravity and Pi.

## Screenshots

Mobile views using sample data

<img src="assets/speed.png" alt="Turn speed" width="280"> <img src="assets/cache.png" alt="Prompt cache" width="280"> <img src="assets/context.png" alt="Context profiler" width="280">

[Context & Token Profiler specification](docs/context-token-profiler.md)

## What the pills show

| Pill | Shows |
| --- | --- |
| `43.4tok/s` | Average output throughput of the last completed turn, including tool runs and waits. |
| `Cache 4:32` | Prompt cache ratio of this chat, with a freshness countdown (5-minute idle TTL heuristic). |
| `Ctx ~62.9K` | How much of this chat's context window is used. Click for a breakdown by message type and per-skill usage. |

Open **Context** on desktop or **Usage → Context** in compact mode. The profiler opens on **Overview**, which separates window occupancy, recent output and native session output. Use Refresh after a turn.

- **Context** splits the visible timeline into model-generated text and arguments, returned data, user input and attributable instructions. Switch between the latest segment and scanned history (up to 1,000 items). Estimates use four UTF-16 code units per token. Available commands do not establish prompt residency.
- **Consumption** shows provider counters and source coverage. Cache reads are already included in total input. Reasoning may overlap output. Unknown values and partial subtotals must be interpreted separately from observed zeros.
- **Waste** ranks candidates such as repeated reads and large results. Open evidence to inspect contributing events. Overlap counts once in the headline. Affected volume is not a prediction of savings.
- **Automation** finds repeated read sequences locally. Opt in per workspace to compare sessions and label attempts by workload, workflow version and outcome. Use anonymous labels. Summaries use a rolling 30-day window in the host's private profiler cache. Opting out removes saved workspace summaries. Suggestions never execute commands.

On narrow screens, **Usage** opens Speed, Cache and Context in one panel.
Wide layouts show three separate pills. Use Paseo’s native Usage view for
account limits and reset times. The plugin no longer issues STOP warnings.

## Token usage sidebar

The **Token usage** sidebar merges all providers into one unified efficiency dashboard with:
- Efficiency KPIs (total burn, cache hit ratio, fresh uncached burn, and output yield) with health badges.
- One horizontal stacked bar grouped by provider color family and model shades, with click-to-focus filtering.
- Automated day-to-day insights (top burn driver, cache miss hotspot, peak burn day) and sortable model cards.
- A unified multi-day stacked bar chart (**By provider** and **Cache vs fresh** modes) for 7-day, monthly, and custom HKT date ranges.

## Install

Requires Paseo daemon and client 0.11.0 or later with plugins enabled.

```sh
paseo plugin install npm:paseo-token-monitor-plugins
```

You can also paste `npm:paseo-token-monitor-plugins` into
**Settings → Plugins → Plugin source** in the app.

To work on the plugin source instead:

```sh
npm install
npm run typecheck
npm test
paseo plugin install <path-to-this-repo>
```

Install on the daemon whose session history you want to view. After editing source:

```sh
paseo plugin reload paseo-token-monitor-plugins
paseo plugin ls paseo-token-monitor-plugins
```

## How it works, privacy, and limits

- History is computed from retained local CLI logs (`CODEX_HOME`,
  `CLAUDE_CONFIG_DIR` / `CLAUDE_HOME`, and `GROK_HOME` are honored). Nothing is
  written to the source logs; only model names and token aggregates reach the
  client.
- History excludes deleted logs, other devices and unrecorded usage.
