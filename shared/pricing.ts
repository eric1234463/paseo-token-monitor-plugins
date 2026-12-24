import type { TokenTotals } from "./history";

export interface ModelPricingRate {
  /** Stable identifier for the matched pricing tier. */
  id: string;
  /** Human-readable tier label. */
  label: string;
  /** USD per 1,000,000 uncached input tokens. */
  inputPerMillion: number;
  /** USD per 1,000,000 cached input read tokens. */
  cacheReadPerMillion: number;
  /** USD per 1,000,000 output tokens. */
  outputPerMillion: number;
}

export interface EstimatedCostBreakdown {
  rate: ModelPricingRate;
  inputUsd: number;
  cacheReadUsd: number;
  outputUsd: number;
  totalUsd: number;
  /** Estimated USD saved by prompt cache hits vs paying full input rate. */
  cacheSavingsUsd: number;
}

interface PricingRule extends ModelPricingRate {
  match: RegExp;
}

const MILLION = 1_000_000;

/**
 * Public API list rates (USD per 1M tokens) ordered from most specific to most general.
 * Used for estimated API billing only; excludes subscription plans, batch/off-peak discounts,
 * long-context surcharges, and cache-write multipliers.
 */
const MODEL_PRICING_RULES: readonly PricingRule[] = [
  // Explicit free-tier models (e.g. muse-ember-1.1-free, model:free)
  {
    id: "free-tier",
    label: "Free tier",
    match: /(?:^|[-_:/])free$/,
    inputPerMillion: 0,
    cacheReadPerMillion: 0,
    outputPerMillion: 0,
  },

  // Anthropic Claude 5.x
  {
    id: "claude-fable-5",
    label: "Claude Fable 5",
    match: /^claude-fable(?:[-_.]5(?:[-_.]\d+)?)?/,
    inputPerMillion: 8.0,
    cacheReadPerMillion: 0.2,
    outputPerMillion: 40.0,
  },
  {
    id: "claude-opus-5",
    label: "Claude Opus 5",
    match: /^claude-(?:opus-5|5(?:[-_.]\d+)?-opus)/,
    inputPerMillion: 4.0,
    cacheReadPerMillion: 0.2,
    outputPerMillion: 20.0,
  },
  {
    id: "claude-sonnet-5",
    label: "Claude Sonnet 5",
    match: /^claude-(?:sonnet-5|5(?:[-_.]\d+)?-sonnet)/,
    inputPerMillion: 2.0,
    cacheReadPerMillion: 0.1,
    outputPerMillion: 10.0,
  },
  {
    id: "claude-haiku-5",
    label: "Claude Haiku 5",
    match: /^claude-(?:haiku-5|5(?:[-_.]\d+)?-haiku)/,
    inputPerMillion: 0.1,
    cacheReadPerMillion: 0.01,
    outputPerMillion: 0.5,
  },

  // Anthropic Claude 4.x / 3.x
  {
    id: "claude-opus-4.5",
    label: "Claude Opus 4.5/4.6",
    match: /^claude-(?:opus-4[-_.][56]|4[-_.][56]-opus)/,
    inputPerMillion: 5.0,
    cacheReadPerMillion: 0.5,
    outputPerMillion: 25.0,
  },
  {
    id: "claude-opus-4",
    label: "Claude Opus 4/3",
    match: /^claude-(?:opus-4|4(?:[-_.]1)?-opus|3-opus|opus$)/,
    inputPerMillion: 15.0,
    cacheReadPerMillion: 1.5,
    outputPerMillion: 75.0,
  },
  {
    id: "claude-sonnet-4",
    label: "Claude Sonnet 4/3.x",
    match: /^claude-(?:sonnet-4|4(?:[-_.]\d+)?-sonnet|3[-_.][57]-sonnet|sonnet)/,
    inputPerMillion: 3.0,
    cacheReadPerMillion: 0.3,
    outputPerMillion: 15.0,
  },
  {
    id: "claude-haiku-4.5",
    label: "Claude Haiku 4.5",
    match: /^claude-(?:haiku-4[-_.]5|4[-_.]5-haiku)/,
    inputPerMillion: 1.0,
    cacheReadPerMillion: 0.1,
    outputPerMillion: 5.0,
  },
  {
    id: "claude-3.5-haiku",
    label: "Claude 3.5 Haiku",
    match: /^claude-3[-_.]5-haiku/,
    inputPerMillion: 0.8,
    cacheReadPerMillion: 0.08,
    outputPerMillion: 4.0,
  },
  {
    id: "claude-haiku",
    label: "Claude Haiku",
    match: /^claude-(?:3-haiku|haiku)/,
    inputPerMillion: 0.25,
    cacheReadPerMillion: 0.03,
    outputPerMillion: 1.25,
  },

  // OpenAI GPT-6 family
  {
    id: "gpt-6-astra",
    label: "GPT-6 Astra",
    match: /^gpt-6(?:[-_.]\d+)?-astra/,
    inputPerMillion: 8.0,
    cacheReadPerMillion: 0.4,
    outputPerMillion: 40.0,
  },
  {
    id: "gpt-6-sol",
    label: "GPT-6 Sol",
    match: /^gpt-6(?:[-_.]\d+)?-sol/,
    inputPerMillion: 2.0,
    cacheReadPerMillion: 0.1,
    outputPerMillion: 10.0,
  },
  {
    id: "gpt-6-terra",
    label: "GPT-6 Terra",
    match: /^gpt-6(?:[-_.]\d+)?-terra/,
    inputPerMillion: 0.5,
    cacheReadPerMillion: 0.025,
    outputPerMillion: 2.5,
  },
  {
    id: "gpt-6-luna",
    label: "GPT-6 Luna",
    match: /^gpt-6(?:[-_.]\d+)?-luna/,
    inputPerMillion: 0.1,
    cacheReadPerMillion: 0.005,
    outputPerMillion: 0.5,
  },

  // OpenAI GPT-5 / GPT-4 / o-series
  {
    id: "gpt-5-pro",
    label: "GPT-5 Pro",
    match: /^gpt-5(?:[-_.]\d+)?-pro/,
    inputPerMillion: 15.0,
    cacheReadPerMillion: 1.5,
    outputPerMillion: 120.0,
  },
  {
    id: "gpt-5-nano",
    label: "GPT-5 Nano",
    match: /^gpt-5(?:[-_.]\d+)?-nano/,
    inputPerMillion: 0.05,
    cacheReadPerMillion: 0.005,
    outputPerMillion: 0.4,
  },
  {
    id: "gpt-5-mini",
    label: "GPT-5 Mini",
    match: /^gpt-5(?:[-_.]\d+)?-mini/,
    inputPerMillion: 0.25,
    cacheReadPerMillion: 0.025,
    outputPerMillion: 2.0,
  },
  {
    id: "gpt-5",
    label: "GPT-5",
    match: /^gpt-5(?:[-_.]\d+)?(?:$|[-_])/,
    inputPerMillion: 1.25,
    cacheReadPerMillion: 0.125,
    outputPerMillion: 10.0,
  },
  {
    id: "gpt-4.1-nano",
    label: "GPT-4.1 Nano",
    match: /^gpt-4[-_.]1-nano/,
    inputPerMillion: 0.1,
    cacheReadPerMillion: 0.025,
    outputPerMillion: 0.4,
  },
  {
    id: "gpt-4.1-mini",
    label: "GPT-4.1 Mini",
    match: /^gpt-4[-_.]1-mini/,
    inputPerMillion: 0.4,
    cacheReadPerMillion: 0.1,
    outputPerMillion: 1.6,
  },
  {
    id: "gpt-4.1",
    label: "GPT-4.1",
    match: /^gpt-4[-_.]1(?:$|[-_])/,
    inputPerMillion: 2.0,
    cacheReadPerMillion: 0.5,
    outputPerMillion: 8.0,
  },
  {
    id: "gpt-4o-mini",
    label: "GPT-4o Mini",
    match: /^gpt-4o-mini/,
    inputPerMillion: 0.15,
    cacheReadPerMillion: 0.075,
    outputPerMillion: 0.6,
  },
  {
    id: "gpt-4o",
    label: "GPT-4o",
    match: /^gpt-4o(?:$|[-_])/,
    inputPerMillion: 2.5,
    cacheReadPerMillion: 1.25,
    outputPerMillion: 10.0,
  },
  {
    id: "o3-pro",
    label: "o3 Pro",
    match: /^o3-pro(?:$|[-_])/,
    inputPerMillion: 20.0,
    cacheReadPerMillion: 2.0,
    outputPerMillion: 80.0,
  },
  {
    id: "o4-mini",
    label: "o4 Mini",
    match: /^o4-mini(?:$|[-_])/,
    inputPerMillion: 1.1,
    cacheReadPerMillion: 0.275,
    outputPerMillion: 4.4,
  },
  {
    id: "o3-mini",
    label: "o3 Mini",
    match: /^o3-mini(?:$|[-_])/,
    inputPerMillion: 1.1,
    cacheReadPerMillion: 0.55,
    outputPerMillion: 4.4,
  },
  {
    id: "o3",
    label: "o3",
    match: /^o3(?:$|[-_])/,
    inputPerMillion: 2.0,
    cacheReadPerMillion: 0.5,
    outputPerMillion: 8.0,
  },
  {
    id: "o1-mini",
    label: "o1 Mini",
    match: /^o1-mini(?:$|[-_])/,
    inputPerMillion: 1.1,
    cacheReadPerMillion: 0.55,
    outputPerMillion: 4.4,
  },
  {
    id: "o1",
    label: "o1",
    match: /^o1(?:$|[-_])/,
    inputPerMillion: 15.0,
    cacheReadPerMillion: 7.5,
    outputPerMillion: 60.0,
  },

  // Google Gemini 4 / Helium / Antigravity
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon",
    match: /^gemini-(?:4-)?carbon/,
    inputPerMillion: 4.0,
    cacheReadPerMillion: 0.2,
    outputPerMillion: 20.0,
  },
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    match: /^gemini-(?:(?:4-)?neon|pro-orchestrator-neon)/,
    inputPerMillion: 3.0,
    cacheReadPerMillion: 0.15,
    outputPerMillion: 15.0,
  },
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen / Helium",
    match: /^gemini-(?:(?:4-)?hydrogen|(?:4-)?helium)/,
    inputPerMillion: 1.5,
    cacheReadPerMillion: 0.075,
    outputPerMillion: 7.5,
  },
  {
    id: "gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    match: /^gemini-(?:3[-_.]8-flash|flash-worker)/,
    inputPerMillion: 0.75,
    cacheReadPerMillion: 0.0375,
    outputPerMillion: 3.75,
  },
  {
    id: "gemini-3-flash-lite",
    label: "Gemini 3 Flash-Lite",
    match: /^gemini-3(?:[-_.]\d+)?-flash-lite/,
    inputPerMillion: 0.25,
    cacheReadPerMillion: 0.025,
    outputPerMillion: 1.5,
  },
  {
    id: "gemini-3-pro",
    label: "Gemini 3 Pro",
    match: /^gemini-3(?:[-_.]\d+)?-pro/,
    inputPerMillion: 2.0,
    cacheReadPerMillion: 0.2,
    outputPerMillion: 12.0,
  },
  {
    id: "gemini-3-flash",
    label: "Gemini 3 Flash",
    match: /^gemini-3(?:[-_.]\d+)?-flash/,
    inputPerMillion: 0.5,
    cacheReadPerMillion: 0.05,
    outputPerMillion: 3.0,
  },
  {
    id: "gemini-2.5-flash-lite",
    label: "Gemini 2.5 Flash-Lite",
    match: /^gemini-2[-_.]5-flash-lite/,
    inputPerMillion: 0.1,
    cacheReadPerMillion: 0.01,
    outputPerMillion: 0.4,
  },
  {
    id: "gemini-2.5-flash",
    label: "Gemini 2.5 Flash",
    match: /^gemini-2[-_.][05]-flash/,
    inputPerMillion: 0.3,
    cacheReadPerMillion: 0.03,
    outputPerMillion: 2.5,
  },
  {
    id: "gemini-2.5-pro",
    label: "Gemini 2.5 Pro",
    match: /^gemini-(?:2[-_.]5-pro|pro$)/,
    inputPerMillion: 1.25,
    cacheReadPerMillion: 0.3125,
    outputPerMillion: 10.0,
  },

  // xAI Grok
  {
    id: "grok-4.6",
    label: "Grok 4.6/4.7",
    match: /^grok-4[-_.][67]/,
    inputPerMillion: 2.0,
    cacheReadPerMillion: 0.5,
    outputPerMillion: 6.0,
  },
  {
    id: "grok-4.3",
    label: "Grok 4.3/4.20",
    match: /^grok-4[-_.](?:3|20)/,
    inputPerMillion: 1.25,
    cacheReadPerMillion: 0.3125,
    outputPerMillion: 2.5,
  },
  {
    id: "grok-4-fast",
    label: "Grok Fast",
    match: /^grok-(?:4-fast|code-fast)/,
    inputPerMillion: 0.2,
    cacheReadPerMillion: 0.05,
    outputPerMillion: 0.5,
  },
  {
    id: "grok-build",
    label: "Grok Build",
    match: /^grok-build/,
    inputPerMillion: 1.0,
    cacheReadPerMillion: 0.25,
    outputPerMillion: 2.0,
  },
  {
    id: "grok-3-mini",
    label: "Grok 3 Mini",
    match: /^grok-3-mini/,
    inputPerMillion: 0.3,
    cacheReadPerMillion: 0.075,
    outputPerMillion: 0.5,
  },
  {
    id: "grok-4",
    label: "Grok 4/3",
    match: /^grok-[34](?:$|[-_])/,
    inputPerMillion: 3.0,
    cacheReadPerMillion: 0.75,
    outputPerMillion: 15.0,
  },

  // DeepSeek
  {
    id: "deepseek-v4.1-flash-fast",
    label: "DeepSeek V4.1 Flash Fast",
    match: /^deepseek-v4(?:[-_.]\d+)?-flash-fast/,
    inputPerMillion: 0.3,
    cacheReadPerMillion: 0.007,
    outputPerMillion: 1.2,
  },
  {
    id: "deepseek-v4-flash",
    label: "DeepSeek V4 Flash",
    match: /^deepseek-v4(?:[-_.]\d+)?-flash/,
    inputPerMillion: 0.15,
    cacheReadPerMillion: 0.007,
    outputPerMillion: 0.6,
  },
  {
    id: "deepseek-r1",
    label: "DeepSeek R1",
    match: /^deepseek-(?:r1|reasoner)/,
    inputPerMillion: 0.55,
    cacheReadPerMillion: 0.14,
    outputPerMillion: 2.19,
  },
  {
    id: "deepseek-v3",
    label: "DeepSeek V3",
    match: /^deepseek-(?:v3|chat)/,
    inputPerMillion: 0.27,
    cacheReadPerMillion: 0.07,
    outputPerMillion: 1.1,
  },

  // Meta Muse
  {
    id: "muse-spark-contributor",
    label: "Muse Spark Contributor",
    match: /^muse-spark(?:[-_.]\d+(?:[-_.]\d+)?)?-contributor/,
    inputPerMillion: 0.1,
    cacheReadPerMillion: 0.005,
    outputPerMillion: 0.2,
  },
  {
    id: "muse-spark",
    label: "Muse Spark",
    match: /^muse-spark/,
    inputPerMillion: 1.25,
    cacheReadPerMillion: 0.0625,
    outputPerMillion: 4.25,
  },
  {
    id: "muse-ember",
    label: "Muse Ember",
    match: /^muse-ember/,
    inputPerMillion: 0.07,
    cacheReadPerMillion: 0.002,
    outputPerMillion: 0.35,
  },

  // Z.ai GLM
  {
    id: "glm-5-flash",
    label: "GLM-5 Flash",
    match: /^glm-5(?:[-_.]\d+)?-flash/,
    inputPerMillion: 0.15,
    cacheReadPerMillion: 0.03,
    outputPerMillion: 0.5,
  },

  // Moonshot Kimi
  {
    id: "kimi-k3-pro",
    label: "Kimi K3 Pro",
    match: /^kimi-k3(?:[-_.]\d+)?-pro/,
    inputPerMillion: 2.0,
    cacheReadPerMillion: 0.2,
    outputPerMillion: 10.0,
  },
];

function normalizeModelName(model: string): string {
  const trimmed = model.trim().toLowerCase();
  const slashIndex = trimmed.lastIndexOf("/");
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
}

/**
 * Look up public API list pricing for a model name.
 * Returns null for unrecognized models so callers never fabricate costs.
 */
export function lookupModelPricing(model: string): ModelPricingRate | null {
  if (!model || typeof model !== "string") return null;
  const normalized = normalizeModelName(model);
  if (!normalized || normalized === "unknown model") return null;
  for (const rule of MODEL_PRICING_RULES) {
    if (rule.match.test(normalized)) {
      return {
        id: rule.id,
        label: rule.label,
        inputPerMillion: rule.inputPerMillion,
        cacheReadPerMillion: rule.cacheReadPerMillion,
        outputPerMillion: rule.outputPerMillion,
      };
    }
  }
  return null;
}

/**
 * Estimate API billing in USD for a single model's aggregated token totals.
 * Returns null if the model has no known rate or required token counters are missing.
 */
export function estimateModelApiCost(
  model: string,
  totals: Pick<TokenTotals, "input" | "cacheInput" | "output">,
): EstimatedCostBreakdown | null {
  const rate = lookupModelPricing(model);
  if (!rate) return null;
  if (totals.input === null || totals.cacheInput === null || totals.output === null) return null;
  if (!Number.isFinite(totals.input) || !Number.isFinite(totals.cacheInput) || !Number.isFinite(totals.output)) {
    return null;
  }
  const inputUsd = (totals.input / MILLION) * rate.inputPerMillion;
  const cacheReadUsd = (totals.cacheInput / MILLION) * rate.cacheReadPerMillion;
  const outputUsd = (totals.output / MILLION) * rate.outputPerMillion;
  const totalUsd = inputUsd + cacheReadUsd + outputUsd;
  const cacheSavingsUsd = (totals.cacheInput / MILLION) * Math.max(0, rate.inputPerMillion - rate.cacheReadPerMillion);
  return { rate, inputUsd, cacheReadUsd, outputUsd, totalUsd, cacheSavingsUsd };
}

export function formatEstimatedUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return "N/A";
  if (value === 0) return "$0.00";
  if (value < 0.01) return "<$0.01";
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
