Track usage across Codex, Claude, Grok, Devin, Antigravity and Pi in Paseo. Composer pills show turn speed, cache freshness and a breakdown of the current session. The Token usage sidebar shows per-model history, daily charts and skill analysis.

## Setup

Requires Paseo daemon and client 0.11.0 or later with plugins enabled. Use Paseo’s native Usage view for account limits and reset times.

Custom log locations are honored through CODEX_HOME, CLAUDE_CONFIG_DIR or CLAUDE_HOME, GROK_HOME, XDG_DATA_HOME (Devin), and ANTIGRAVITY_HOME (Antigravity). Antigravity token history and turn output read retained local transcripts under brain/<sessionId>/.system_generated/logs/transcript.jsonl, and live turn speed falls back to ACP turn usage when available.

## Usage display

On narrow screens, the Usage pill opens Speed, Cache and Breakdown in one panel. Breakdown shows visible token shares, skill triggers and file reads, the five most frequently called tools and MCP activity by server. The popover flags partial scans.

The tokens pill shows average throughput for the last completed turn, measured as reported output tokens divided by full elapsed time including tool runs and waits. The popover shows output count, elapsed seconds, and completion time in HKT (UTC+8). Running, failed, or missing turns keep the previous completed reading.

The cache pill shows the cache ratio from the latest reported usage in the current chat with a countdown to expiry. Expiry assumes a five minute idle TTL and is a freshness hint rather than a billing signal. Claude, Codex, Devin, and Antigravity report cache reads; Grok cache ratio is unavailable.

Paseo displays the basic context reading. In the Token usage sidebar, choose an agent and explore Context, Consumption, Waste and Automation to investigate repeated work. Cross-session Automation comparisons require workspace opt-in.

## Token history

The **Token usage** sidebar merges all supported providers (Codex, Claude, Grok, Devin, Antigravity, and Pi) into a single unified view rather than per-provider tabs. It surfaces efficiency KPIs (total burn, cache hit ratio, fresh uncached burn, and output yield with health ratings), a single horizontal stacked bar grouped by provider hue and model shades, automated day-to-day insights, and a sortable model breakdown. Input excludes cache reads; total input is input plus cache reads.

The date range defaults to the last 7 days in HKT (UTC+8), with daily, monthly, and custom From and To range options. Multi-day ranges include a unified daily stacked bar chart with **By provider** and **Cache vs fresh** modes plus an active-day average indicator. Each day total is total input plus output.

## Data access and limits

The Token usage screen offers optional automatic recording on the daemon host, including when no panel is open. With consent, the plugin stores activity counters and pseudonymous identifiers in a private local SQLite database for 90 days. Weekly reports are generated locally on Mondays at 09:00 UTC+8 and retained for a year. You can pause, exclude a workspace or delete the analytics. A separately configured review agent may share report summaries with its model provider.

The plugin reads local session logs, agent usage counters and saved speed readings under the daemon cache directory. It does not read account credentials or fetch subscription windows. Nothing is written to the source logs.

History excludes deleted logs, other devices, custom provider homes, older Antigravity sessions without transcript.jsonl, and unrecorded usage. Missing counters display as not provided rather than zero. Claude cache ratio excludes cache writes because that counter is not exposed. Devin cache input is not recorded for every request; missing counters display as not provided. File failures appear as incomplete coverage. The pills cannot intercept sends or stop a running turn.
