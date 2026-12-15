# Paseo Token Analyst

Token analysis and a usage gateway for Paseo. Composer pills, per-model history,
and account windows turn Codex, Claude, and Grok usage into readable numbers,
and a pull-based resume prompt hands unfinished work to a new agent before an
account limit is reached.

## Screenshots

Composer pills:

![Composer pills](assets/pills.png)

Usage popover with account windows:

![Usage popover](assets/usage.png)

Limits popover:

![Limits popover](assets/limits.png)

Context popover:

![Context popover](assets/context.png)

Cache popover:

![Cache popover](assets/cache.png)

## What the pills show

| Pill | Shows |
| --- | --- |
| `5h 100% · W 47%` | Remaining five-hour and weekly allowance, with reset times in HKT (UTC+8). Turns into a red `STOP` warning at 90% (5-hour) or 95% (weekly) used. |
| `43.4tok/s` | Average output throughput of the last completed turn, including tool runs and waits. |
| `Cache 4:32` | Prompt cache ratio of this chat, with a freshness countdown (5-minute idle TTL heuristic). |
| `Ctx ~62.9K` | How much of this chat's context window is used. Click for a breakdown by message type and per-skill usage. |

Clicking the Context pill opens the context breakdown popover:

- **Message-type parts & overhead**: estimates visible timeline parts (~4 chars/token, capped at 20,000 chars per item), splits out `mcp__` tools, and shows `System prompt & definitions` as reported window use minus the visible estimate.
- **Skill token breakdown**: detects successful canonical `read`/`read_file` tool calls for `.../<skill>/SKILL.md` directly from the scanned timeline (no filesystem reads; failed, canceled, or running reads are excluded, while repeated or partial reads count as observed; completed reads without returned text still count as reads and mark content unavailable rather than zero) and preserves tool-call and `/mention` invocation signals. Works even when the provider does not expose `commands()`.
- **Separated totals without double counting**: keeps `SKILL.md` content tokens (from full observed returned text at ~4 chars/token without the 20,000-char part cap; already attributed to **Tool calls** or **MCP tools** and not additive—because skill reads are uncapped, they can exceed capped category totals) separate from loaded skill metadata (`commands()` names and descriptions, already inside **System prompt & definitions**), and bounds listed rows (`30` via RPC, `8` initially in the popover) while keeping distinct totals across all observed skills. Counts reflect reads and invocations observed in scanned timeline history (up to the latest 1,000 items), not guaranteed current residency after compaction.

Clicking the limits pill opens the usage popover: usage bars, extra provider
windows, and a **Copy resume prompt** button. Missing data shows `Not provided`,
never zero.

On mobile and narrow windows, a single **Usage** pill opens Limits, Speed,
Cache, and Context tabs. It shows the red **STOP** warning when the usage
gateway trips. Wide layouts keep the four separate metric pills.

## Handoff before the limit hits

Paseo plugins cannot block a send or stop a running turn, so the plugin works as
a soft stop-line plus a handoff:

- **Copy resume prompt** in the limits popover copies a prompt for a new agent.
  The new agent reads the old agent's timeline with `paseo logs <agent-id>`,
  inspects the repo, worktree, and uncommitted changes itself, then continues
  the unfinished work.

## Token usage sidebar

The **Token usage** sidebar page shows a Codex and Claude account overview, then
per-provider tabs with model totals: input, cache input, total input, and
output. The default range is the last 7 days in HKT, with daily, monthly, and
custom date ranges, and a daily stacked bar chart for 7-day and monthly views.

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

Install on the daemon whose account usage you want to view. After editing source:

```sh
paseo plugin reload paseo-token-monitor-plugins
paseo plugin ls paseo-token-monitor-plugins
```

## How it works, privacy, and limits

- Codex and Grok usage comes from the connected host's usage API. Claude uses
  the same data when available, otherwise the daemon calls the Claude Code
  OAuth usage endpoint with the existing local sign-in (this endpoint is not a
  documented public contract and can change).
- Credentials stay in server memory and are sent only to Anthropic's usage
  endpoint. They never appear in RPC results, client bundles, files, or logs.
- History is computed from retained local CLI logs (`CODEX_HOME`,
  `CLAUDE_CONFIG_DIR` / `CLAUDE_HOME`, and `GROK_HOME` are honored). Nothing is
  written to the source logs; only model names and token aggregates reach the
  client.
- Account windows cover the whole configured account, including other chats.
  This is not an account billing report: deleted logs, other devices, and
  unrecorded usage are excluded.
