# AGENTS.md

Repository guidance for coding agents working on `paseo-token-monitor-plugins` (**Token analyst**).

## Project Structure

- `index.client.tsx` / `index.server.ts`: Paseo plugin entrypoints registering composer pills (`usage-tokens`, `usage-cache`, `usage-context`), the `token-history` sidebar item/surface, and RPC handlers.
- `shared/`: Pure TypeScript contracts, RPC schemas (`defineRpc` + `zod`), provider registry (`shared/providers.ts`), and aggregation/analytics helpers (`shared/history.ts`, `shared/usage.ts`, `shared/context.ts`, `shared/profiler*.ts`). Keep all calculations pure and unit-tested here.
- `server/`: Local log readers and daemon-side RPC implementations (read-only access to local CLI logs for Codex, Claude, Grok, Devin, Antigravity, and Pi). Never mutate user session logs.
- `client/`: React Native UI components rendered inside Paseo (`client/history.tsx`, `client/bar-chart.tsx`, `client/usage.tsx`, `client/context.tsx`, `client/profiler-*.tsx`).
- `tests/`: Node `node:test` suites (`*.test.cjs`) running against `.test-build/` (compiled via `tsconfig.test.json`).

## Sidebar Token Usage UI (`client/history.tsx`, `client/bar-chart.tsx`)

- **Unified multi-provider view (no provider tabs):** Do not split the sidebar page into per-provider tabs. Merge all active providers into one unified view.
- **Single long proportional share bar:** Render one horizontal stacked bar grouped contiguously by provider hue family (`PROVIDER_PALETTES` in `client/bar-chart.tsx`), with tonal shades separating individual models inside each provider. Clicking a bar segment, provider chip, or model legend item filters/focuses without losing the unified bar context.
- **Day-to-day efficiency & cache analysis:** Surface actionable KPIs (`Total burn`, `Cache hit ratio`, `Fresh burn`, `Output yield`) with semantic health badges (never color alone), automated day-to-day insights (`Top burn driver`, `Cache miss hotspot`, `Peak burn day`), a merged multi-day `DailyTokenChart` (`By provider` and `Cache vs fresh` modes), and sortable model efficiency cards (`Total`, `Fresh burn`, `Cache %`, `Output`).
- **Honest missing-data semantics:** Missing counters remain `null` ("Not provided" / `N/A`), never coerced to `0`. All dates and timestamps use HKT (`UTC+8`).

## UI & Theme Conventions

- Use Paseo theme tokens (`theme.colors.surface0/1/2`, `border`, `foreground`, `foregroundMuted`, `accent`, `accentForeground`, `statusSuccess`, `statusWarning`, `statusDanger`) for surfaces, borders, text, and status badges so both dark and light modes stay high-contrast.
- Use `fontVariant: ["tabular-nums"]` on numeric counters and ratios.
- Support both desktop (`layout.compact === false`) and mobile/narrow (`layout.compact === true`) layouts without horizontal overflow.
- Keep RPC contracts in `shared/*.ts` backward compatible when evolving client UI.

## Verification

```sh
npm run typecheck
npm test
```

Reloading the plugin in a local Paseo daemon after edits:

```sh
paseo plugin reload paseo-token-monitor-plugins
```
