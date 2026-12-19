# Paseo Token Analyst

Track turn speed and prompt caching in Paseo. Use the Token usage sidebar for skill and workflow analysis.
The profiler shows where tokens go and flags repeated work across Codex, Claude,
Grok, Devin, Antigravity and Pi.

## Screenshots

Mobile views using sample data

<img src="assets/speed.png" alt="Turn speed" width="280"> <img src="assets/cache.png" alt="Prompt cache" width="280">

[Context & Token Profiler specification](docs/context-token-profiler.md)

## Automatic recording and weekly review

In **Token usage → Automatic Recording & Weekly Review**, select **Enable recording** once on the daemon host. Token Analyst then records new activity even when the sidebar is closed. Pausing collection keeps the existing analytics and skips the paused interval on resume. Use **Weekly** to control local report generation and eligibility for AI review. Expand **Details** for storage, coverage and deletion controls. Select an agent on this page to manage workspace exclusion. The profiler's workspace-specific Automation summaries have separate controls.

The recorder keeps local detail for 90 days in `~/.local/share/paseo-token-monitor-plugins/analytics.sqlite`. Its weekly Markdown reports use `reports/YYYY-Www.md` in the same directory. Weeks start on Monday at 00:00 UTC+8. Reports cover the previous week and are due Monday at 09:00 UTC+8. Check coverage before comparing a first or incomplete week.

For an optional interactive review, use the [weekly skill review runbook](docs/weekly-skill-review.md) from a source checkout. Configure Paseo Schedule on the same host with cron `0 9 * * 1`, timezone `Asia/Taipei`, local checkout and auto-archiving off. The agent runs `node scripts/weekly-review.mjs --wait` from the repo root. The helper only releases verified summaries for the expected week. The plugin itself does not create an agent or send reports to a model. A separately scheduled agent uses its configured model to interpret the sanitized aggregates. Pause the schedule in Paseo to stop agent launches.

### Skill costs

Open **Token usage → Skill costs** for the current or previous HKT week. The sidebar and weekly report use the same local data. The view covers all supported providers and groups usage by skill, provider and matching method.

**Skill performance per turn** shows six consecutive HKT weeks ending in the selected week. Pick a skill, provider, model and match group, then tap a metric to compare its weekly mean, P50 (median) and P90. Bars show median size. Percentiles use linear interpolation at position `(n - 1) × p` in the sorted sample. With one observation all three figures coincide.

| Metric | One sample |
|---|---|
| Total tokens | All matched input, including cache reads, plus output |
| Fresh + output | Non-read input plus output |
| Elapsed | Paseo turn start to finish, including tool calls and waits |
| Reported USD | Sum of native charges when every matched record supplies a cost |

The sample is one turn with a single observed skill. It can include other work or several reads. A mixed turn combines exact and inferred units once in a separate group. A turn without matched usage can still contribute elapsed time. Multi-skill turns stay out of individual skills. Incomplete cost samples are omitted. Each metric shows its own sample size and keeps missing values distinct from measured zeros.

Weekly P50 changes require two adjacent fully observed weeks, complete samples and a positive baseline. Use **Last week** to compare closed weeks. Content fingerprints can help compare edits within the six-week window. They refer to observed file content, including possible partial reads. Unknown or conflicting content stays out of fingerprint comparisons. Week and content rows are two views of the same turns. Check workload, completion counts and sample size before attributing a change to an edit.

- **Exact turn ID** requires the same provider, session and native turn key. A real ID match wins even if the clock differs.
- **Time-window estimate** requires a single matching turn within the same provider and session. The start is excluded and the end is included. Antigravity timestamps stored on a whole second are treated as covering that second. If two turns could match, the unit stays ambiguous.

Each native usage record counts once. A mixed turn may appear in both groups, so do not add their turn counts. Shared, no-skill, ambiguous and unmatched records are listed separately. A usage record and its matched turn must belong to the same week.

These are token totals associated with a turn. Reading a skill file can be the only evidence, and unrelated work can happen in the same turn. Compare similar tasks and look at non-read input alongside output. Non-read input is already included in input. Missing counters remain unavailable, partial rows show known subtotals and USD appears only when every record supplied it. Provisional provider accounting remains provisional regardless of the matching method.

## What the pills show

| Pill | Shows |
| --- | --- |
| `43.4tok/s` | Average output throughput of the last completed turn, including tool runs and waits. |
| `Cache 4:32` | Prompt cache ratio of this chat, with a freshness countdown (5-minute idle TTL heuristic). |

Open **Token usage → Choose agent** in the sidebar, select a session and open **Context Breakdown & Profiler**. The Context view shows estimated token counts and shares for the visible segment. Expand a category to see tools and contributing events. **Overview** separates window occupancy, recent output and native session output. The composer shows only quick readings, including the combined Usage popover on narrow screens.

- **Context** splits the visible timeline into model-generated text and arguments, returned data, user input and attributable instructions. Switch between the latest segment and scanned history (up to 1,000 items). Estimates use four UTF-16 code units per token. Available commands do not establish prompt residency.
- **Consumption** shows provider counters and source coverage. Cache reads are already included in total input. Reasoning may overlap output. Unknown values and partial subtotals must be interpreted separately from observed zeros.
- **Waste** ranks candidates such as repeated reads and large results. Open evidence to inspect contributing events. Overlap counts once in the headline. Affected volume is not a prediction of savings.
- **Automation** finds repeated read sequences locally. Opt in per workspace to compare sessions and label attempts by workload, workflow version and outcome. Use anonymous labels. Summaries use a rolling 30-day window in the host's private profiler cache. Opting out removes saved workspace summaries. Suggestions never execute commands.

Open **Breakdown** for estimated token counts and shares of the visible text in the current session, largest category first. A partial scan is marked in the popover. The pill itself never reads the timeline.

- **Skill activity** separates verified leading slash commands, successful Skill tool invocations and observed `SKILL.md` reads. A single run can produce all three. Load estimates cover the file text only and show `N/A` if any read lacks content. Use the sidebar for execution costs.
- **Top 5 tools** ranks by calls across the scanned session, including MCP. Ties use estimated tokens, then name.
- **MCP usage** shows the same MCP calls grouped by server, with estimates for arguments and results. These estimates can round or clip separately. Do not add them to category totals.

On narrow screens, **Usage** opens Speed, Cache and Breakdown in one panel.
Wide layouts show three separate pills. Paseo displays basic context usage. Use its native Usage view for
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
