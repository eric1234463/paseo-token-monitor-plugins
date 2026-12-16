# Context & Token Profiler

Draft for Token analyst · 2026-12-16 UTC+8 · source baseline 7d1d4e8 · SDK 0.21.5

## Decision and scope

Help an operator answer three questions from the existing Context pill. What occupies the window? Where did this task spend tokens? Which repeated work could move into a filter, helper, skill or script, and how can we verify the gain?

Analyze locally on demand. Never invoke an LLM, execute a suggested command, edit rules, disable tools, or send telemetry. Preserve speed, cache and history. Use Paseo’s native account usage and provider switching controls. This document specifies future behavior. Existing readers provide evidence, not a complete profiler.

## Evidence and capability gates

The registry in shared/providers.ts and roots in server/providers.ts define six providers. On the local machine, inspect numeric field names and accounting identities only. Sample one recent eligible record per available source (latest modified matching JSONL, last 2 MB, or latest SQLite row with output in read-only mode). No prompts or values retained. Observations establish field presence in that sample only. No live Paseo turn was generated for this survey.

| Provider | Evidence | Native unit and fields | Accounting decision |
| --- | --- | --- | --- |
| Codex | Local JSONL | event_msg token_count info.total_token_usage and last_token_usage contain input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, cache_write_input_tokens, total_tokens | Cumulative delta. Input includes reads. Sample total = input + output with positive reasoning. Show reasoning within output. Write was zero, display separately without adding. |
| Pi | Local JSONL | assistant message.usage input, cacheRead, cacheWrite, output, reasoning, totalTokens | Sample total = input + reads + writes + output. Reasoning was zero. Until a positive sample verifies inclusion, show the counter separately with unknown overlap. |
| Devin / devin-ultrafast | Local read-only sessions.db | message_nodes assistant metadata.metrics input_tokens, cache_read_tokens, output_tokens, context_input_tokens | Sample with positive reads satisfied input + reads = context_input_tokens. Use separate reads for this log shape. Context input describes a request, not current occupancy. |
| Antigravity | Local transcript.jsonl | PLANNER_RESPONSE or CHECKPOINT, input_tokens, cache_read_tokens, output_tokens | Follow server/history.ts separate reads convention, mark derived total provisional until independently reconciled. Deduplicate by session and step_index. |
| Claude | Reader and tests/history.test.cjs fixture only, projects root absent | assistant message.usage input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens | Separate reads and writes. Count writes once. Ignore synthetic messages. Verify a real completed message before labeling adapter verified. |
| Grok | Reader and tests/history.test.cjs fixture only, sessions root absent | usage.json turns[].modelUsage per model inputTokens, cachedReadTokens, outputTokens | History assumes inclusive input. Mark split provisional. No request granularity within turn. Live cache semantics unknown. |

For missing sources, validate against a user-authorized local session when available. Compare two completed units including a cache hit against native totals, replay a duplicate, then verify session identity and turn boundaries. Record parser version and outcome. Never generate paid requests as part of profiling.

SDK evidence from @getpaseo/plugin/dist/server/provider.d.ts ProviderUsage and @getpaseo/protocol/dist/agent-types.d.ts AgentUsage. All six fields are optional — inputTokens, cachedInputTokens, outputTokens, totalCostUsd, contextWindowUsedTokens, contextWindowMaxTokens. No typed breakdown by instruction, reasoning or write. Provider metric labels are display text. Do not parse them. No guarantee every adapter populates every field. Read ref.current()?.lastUsage for occupancy, canonical timeline for visible items and ref.commands() for available command metadata. A command listing does not prove injection.

Keep live and log mappings distinct. In particular shared/providers.ts treats Devin live input as inclusive and Grok live cache as unknown. Never apply those flags to log records. The current server/history.ts drops extra counters and session identity in its public totals. Capture them before aggregation. Reuse server/speed.ts session resolution and turn boundaries where reliable. Never allocate account-wide history to a chat.

## Measurement contract

Every metric carries value (finite nonnegative safe integer or null), unit, source, scope, asOf, quality (reported, derived, estimated, unknown), coverage (complete, partial, unavailable), and reason. Zero requires an observed zero or exact derivation. Mark provisional formulas explicitly. Exclude provisional values from savings comparisons.

* Window = latest reported used and maximum, with age. Percentage only for positive maximum. Show a stale indicator after a turn without a new sample. Never add output to occupancy. Absent occupancy permits a visible estimate labeled ~ with no utilization percentage.
* Consumption = sum of distinct completed units for one provider session, grouped by model and optional turn. Track total input I, cache read C, non-read input N, cache write W, output O, reasoning R. Inclusive sources give N = I − C. Separate sources give N = fresh + W when writes are separate, otherwise N = reported input. I = N + C. W is a detail of N only when documented or reconciled. Never add C or R to I + O. Keep reported cost separate with its own scope. Never equate token reduction with dollars.
* Missing inputs invalidate only dependent calculations. Reject negative, fractional, unsafe, inconsistent or overflowing results. Preserve valid raw fields with diagnostic flags. A partial sum says “known subtotal” with covered / observed units and missing interval warnings. Unknown denominator stays unknown. No cross-source addition for the same event.
* Unit identity = provider + validated session + source-native ID (Claude message ID, Pi entry ID, Devin message ID, Antigravity step, Grok turn index plus model in a versioned file snapshot). Upsert final revision, ignore identical replay. If stable IDs are absent, use file generation and record offset for replay only. Flag ambiguous overlaps. Rebuild on rotation or mutation. Never deduplicate distinct requests by token values alone.
* Codex processes events in file order including the predecessor before a selected interval. Ignore unchanged cumulative snapshots. Difference successive valid monotone counters. At start or counter reset use valid last_token_usage only, marking gaps if totals imply missing history. A missing optional counter breaks that counter's baseline only. Never charge prior history to a resumed turn. Flag ambiguous deltas spanning turns as unassigned.
* Use explicit turn IDs first. Otherwise match a unique completed interval (start, end] on a trusted shared clock and label inferred. Ambiguous events stay session-only. No timestamp-only joins across sessions. An unchanged lastUsage can be stale. Without native records, show latest reported output with scope unknown unless a provider guarantees a fresh turn total. Never sum snapshots. Separate child sessions by default. A parent tool result is visible input, not the child's measured output.

## Attribution

Maintain independent ledgers for visible material and measured model usage. An event can link the two only through stable evidence. Never apportion provider totals by visible character shares.

1. Scan the latest 1,000 canonical items with pagination and deduplicate stable IDs. End the current visible segment at the newest successful compaction when walking backward. Include an explicit replacement summary once. Failed or pending compaction does not reset the segment. Record truncation, missing summary, unknown boundary and incomplete pages. Earlier segments remain eligible for historical analysis only. Even a full scan cannot prove current residency.
2. Split each item into disjoint payload spans. Prefer typed origin and role over text patterns. Assign injected instructions to Harness, user/project rules, skill catalog, tool definitions or memory only with provenance. Tag explicitly injected skill bodies separately. Classify actual user text and attachments as user input. Unknown origin remains unattributed. Never infer Harness by subtraction or identify rules by matching user prose.
3. Model-authored spans include visible reasoning, tool arguments, progress and final replies. Without phase metadata use unclassified assistant text. Tool returns include skill body, file, shell, search, MCP and child result. Use the most specific known type once, keeping tool name and transport as filters. A read of SKILL.md through MCP is one skill body. Slash mentions and command matches indicate activity only. Distinguish available, invoked, read and injected skills. Missing result text is unknown. Exclude UI-only notifications and envelope metadata.
4. Estimate each nonempty text span as ceil(UTF-16 code units / 4), empty = 0. Label heuristic and language sensitivity. Measure full available text length before clipping previews. The existing 20,000 character cap must not silently flatten large results. If only a prefix is available show partial, no extrapolation. Skip binary bodies and unsupported modalities with counts. Never fetch missing content from disk to reconstruct a past read.
5. Visible share = span tokens / sum of measured visible spans in the same segment. Hide percentages for zero denominator. Catalog estimates from commands() stay outside this sum. Show a signed reported-minus-visible difference only for aligned snapshots, with “unexplained difference” and a warning for negative values. Hide it on incomplete scans or unknown alignment. Never turn it into a pie slice.
6. Output headline always uses native O where available. Show R as “of output” only when inclusion is established and R ≤ O. Show O − R as non-reasoning output only then. A separate visible estimate lists generated arguments and replies. No invented exact split or residual labeled final answer.

## Waste detection

Analyze completed events in chronological order within the selected scope. Defaults below are tunable starting points, versioned with each report. Candidates indicate investigation priorities. No rule infers that a model ignored content.

| Rule | Trigger and exclusions | Evidence and suggested action |
| --- | --- | --- |
| Duplicate read | Same workspace, resource, revision or exact content digest, range and complete identical result at least twice in a segment. Reset on compaction or intervening possible mutation. Skip partial or absent results. | Highlight subsequent results only. Link first and repeats. Suggest reuse or changed ranges. Skill reads use the same rule with a skill tag. |
| Large result | One measured result ≥ 4,096 estimated tokens. Truncated samples crossing the threshold are lower-bound observations. | Show tool, size, share and turn. Suggest projection, filtering or local aggregation. No assumed savings. |
| Retry loop | At least two consecutive failures of the same normalized operation and error class in one turn. Exclude cancellations, approval waits, polls and known backoff. | Show failed arguments and returned errors, eventual recovery and count. Suggest input validation or a bounded retry helper. |
| Repeated generation | Same complete nontrivial generated tool arguments ≥ 256 estimated tokens in at least three distinct calls. | Count subsequent argument spans only. Suggest a parameterized helper. Keep repeated status messages separate. |
| Instruction overhead | Proven injected instruction bodies with identical complete blocks ≥ 256 estimated tokens under distinct origins in one request. | Link both origins. Suggest consolidating only after checking precedence. Available unused commands and required checks are never classified as waste. |
| Context pressure | At least two successful compactions in one task. | Show largest observed pre-compaction spans and missing segments as context. No causal attribution or savings number. |

For each finding emit rule/version, scope, confidence, evidence IDs, matched count, measured affected span IDs, limitations and suggested action. High confidence requires complete exact matches, medium covers typed heuristics, low covers incomplete signals. Rank measured findings by descending union of affected span estimates, then frequency, then stable rule ID. Group unmeasured findings separately. Deduplicate by span ID across rules for the headline. Each row can show its own overlap. Never multiply by future calls without measured retention. Never flag hidden reasoning, high output alone, or an unused catalog as waste.

## Automation discovery

Start with current-session patterns. Cross-session analysis is opt-in per workspace. Defaults use a rolling 30-day window and one observation per completed tool call. Mark incomplete histories and report sampled session count.

1. Build ordered traces by task, turn and actor. Break on compaction, errors, permissions, user intervention, writes, unknown side effects or ambiguous concurrency. Keep parallel groups unordered and out of sequential mining. Exclude secret-bearing operations and unparsed shell from suggestions.
2. For allowlisted read operations build a signature from tool family, operation, stable flags, argument key/type shape and result shape. Replace variable IDs, paths and literals with typed slots. Preserve equality relationships within a chain using local slot numbers. Keep different filters, scopes and permission modes distinct. Use only structured references for proven dependencies. Sequence alone is a weaker signal.
3. Enumerate contiguous sequences of length 2–6. Take earliest non-overlapping occurrences per signature per trace. Require ≥ 3 occurrences across ≥ 2 distinct sessions for a recurring recommendation. Same-session repeats remain local hints. Suppress shorter sequences fully covered by a longer one with identical support. Deterministic ties use signature order.
4. Rank by distinct sessions, then observed repeated span volume after the first occurrence, then occurrence count. Deduplicate spans across overlapping recommendations. Display support, example steps, median calls, argument and return volume separately, confidence and missing coverage. No estimate of eliminated model requests from tool count alone.
5. Recommend a filter for repeated large results, a CLI for stable read chains with typed parameters and consistent dependencies, a skill update for repeated discovery requiring judgment. Without dependency evidence label “Review sequence”. Show proposed input slots, minimal result fields and decisions left to the model. Require human review of permissions, freshness and error handling. Never execute or install a recommendation.

## Verification of benefits

Allow explicit task labels, workflow versions and outcomes (success, failure, unknown). A task can encompass retries and linked child sessions with verified unique IDs. Unlinked activity stays separate. A completed turn alone cannot prove success. Compare matched workspace, task class, scope, provider, model and workload band before and after. Show exclusions and sample counts. Exclude unknown outcomes and incomplete accounting from ratios, disclose excluded failures and suppress comparison if coverage differs materially (default > 10 percentage points).

For each cohort divide total I + O of all eligible attempts including failures by successful task count. Show I, C, N, O per success separately, success rate, median elapsed time and retries. Zero successes gives unavailable. Reduction = (baseline − candidate) / baseline for positive baseline. Require ≥ 5 successes per cohort for a directional label. Flag lower success rate or failed required checks and withhold a positive recommendation. Treat comparisons as observational. Report money only with matched native cost scopes. Never convert affected spans directly into savings.

## Interaction design

Keep the existing compact Usage entry and desktop Context pill. No additional composer controls. Preserve the selected agent and reset all drill-downs when switching agents. Open Overview first with window used / max, last completed turn output and session output on separate lines. Show scope, model, UTC+8 time, source, coverage and refresh. A top finding opens its evidence. Expand into four views under the header.

| View | Default content | Interaction |
| --- | --- | --- |
| Context | Reported capacity bar, separate visible composition, instruction evidence and unknowns | Expand category → tool or skill → contributing events. Toggle current segment / scanned history. Explain clipping and compaction. |
| Consumption | Session I, C, N, O and optional W and R, per-turn stacked N + C and separate O | Select turn or model, show source units, unassigned subtotal, output details and visible estimates. Never stack R above O. |
| Waste | Ranked findings with affected volume, overlap and confidence | Filter by rule or tool, open first and repeated events, show reason and suggested change. Use local event references if timeline navigation is unavailable. |
| Automation | Local hints, workspace opt-in, recurring sequences and measured comparisons | Expand trace, view parameters and safeguards, compare labeled versions, disable or clear saved analysis. |

At 320 px use a single column, scrollable view selector and stacked metric rows. At desktop widths align numeric columns. Use accessible labels, keyboard focus, text equivalents for charts and confidence text independent of color. Distinguish loading, no events, no matching patterns, unsupported provider, denied source, stale snapshot and partial scan. Render available panels independently. Never display missing usage as zero. Keep Speed, Cache and Context accessible through the compact Usage pill.

## Service and storage boundaries

Extend the existing server-side context reader with shared typed, versioned schemas. Keep old RPC fields compatible for existing clients. Proposed read-only profile query accepts agent ID, view, scope, optional model/turn, cursor and bounded page size (default 20, maximum 50). Resolve authenticated workspace, session, roots and provider server-side. Reject invalid IDs before any read, especially before a single-file database filter. Never accept caller paths, raw SQL or unrestricted history selectors. Restrict resolved files to approved roots and use parameterized read-only DB access. No unfiltered fallback.

Return snapshot ID, schema and rule version, capability map, coverage and warnings, metric records, requested rows and next cursor. Bind cursors to scope and snapshot. Reject expired or cross-agent cursors. UI ignores stale responses. Explicit separate actions set local consent, task labels and deletion. Refresh on open, manual request or turn completion while open. Cancel on close or agent switch. Reuse immutable summaries keyed by session, source revision and parser version. Keep composer rendering independent of scans. Stream records, cap interactive work at 1,000 timeline items and 16 MiB of native reads per page, resume with cursors. Mark oversize records and incomplete baselines. Never silently publish partial results as complete.

Default storage is memory-only. After opt-in persist only workspace-scoped keyed digests, allowlisted operation shapes, anonymous task/version identifiers, counters, outcomes and timestamps in private local storage. Keep keys separate, rotate on deletion, purge expired records on access and stop collection on opt-out. Delete saved summaries on opt-out. If private storage is unavailable disable persistence. No raw paths, prompts, code, tool arguments, credentials, error bodies or database rows in saved data, RPC diagnostics or exports. Resolve detailed event references only within the active authorized session.

## Acceptance tests

| ID | Fixture or action | Required result |
| --- | --- | --- |
| A01 | Codex totals I=100 C=60 O=20 R=8, replay, then I=160 C=90 O=32 R=12 | Second increment I=60 C=30 N=30 O=12 R=4. Combined I+O=192. Replay contributes zero. |
| A02 | Counter reset, last missing, resumed session, stale ACP snapshot | No negative deltas, inherited totals or fabricated turn output. Gap visible. |
| A03 | Claude fresh 20 write 30 read 150 output 10, repeated message ID | One final record, I=200 N=50 O=10. Pi equivalent yields same result. Missing writes stay unknown when required. |
| A04 | Devin log input 20 read 80 context 100, Antigravity duplicate step, Grok input 100 read 80 with two models | Devin I=100. Antigravity counts once. Grok provisional N=20 for that model, no synthetic request split. |
| A05 | Missing context, positive output, unknown reasoning, malformed cache > input | Output remains visible, dependent split unavailable, no zero substitution. |
| A06 | MCP skill read with 40,000 characters and command listing | One ~10K body, transport filter preserved, metadata separate. A missing body never becomes zero. |
| A07 | Failed then successful compaction, repeated file across boundary, clipped history | No cross-boundary duplicate. No residual assigned to Harness. Current segment and history differ visibly. |
| A08 | Three identical complete 5K-token reads in one segment | Duplicate row 10K, large-result row 15K, union 15K. Changed content or intervening write prevents the duplicate match. |
| A09 | Consecutive failed calls then success, polling and approval events | Retry finding includes failures only. Poll and approval exempt. |
| A10 | A→B→C twice in one session and once in another, same workspace and typed slots | One maximal recommendation after opt-in. No cross-workspace match, no overlapping inflation, no automatic execution. |
| A11 | Baseline five successes plus one failure totaling 600 tokens, candidate five successes totaling 450 | 120 versus 90 per success, 25% reduction. Zero successes hides ratio. Quality regression suppresses endorsement. |
| A12 | Invalid session ID, symlink escape, changed agent mid-read, revoked opt-in | No broad database query, no unauthorized read, no stale render, stored summaries removed. |
| A13 | 320 px and desktop, keyboard and screen reader, denied logs and offline provider | All views reachable, no duplicate account limits, clear source limitations, no blocked composer. |
| A14 | Compare native and displayed totals for each supported adapter with real consented samples | Record per-provider verification independently. Fixture-only adapters retain provisional labels until reconciled. |

Implementation exit requires parser and rule fixtures, RPC isolation tests, native reconciliation for verified adapters, and interactive compact and desktop checks. Deliver accounting first, then attribution and findings, then opt-in discovery and comparisons. No dependency on automation for basic output visibility.
