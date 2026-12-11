/**
 * Anthropic first-party list prices in USD per million tokens. Used to compare the cost of a recorded run with
 * its replay; numbers are estimates, not a bill. Unknown models have no price: their cost is null (shown as "n/a")
 * rather than a guess.
 */
export interface Price {
  input: number;
  output: number;
  /** Cache reads. Defaults to 10% of input. */
  cacheRead?: number;
  /** Cache writes (5-minute TTL). Defaults to 125% of input. 1-hour writes cost 2x input. */
  cacheWrite?: number;
  /**
   * A higher rate card for long prompts: a request whose prompt (uncached, cache-read and cache-write input
   * tokens together) is over `above` tokens is priced at these rates. Its cache prices follow its own input rate.
   */
  longContext?: { above: number; input: number; output: number };
}

export const PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-mythos-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50 },
  "claude-mythos-5-1": { input: 10, output: 50 },
  "claude-fable-5": { input: 10, output: 50 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-opus-4-7": { input: 5, output: 25 },
  "claude-opus-4-6": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, longContext: { above: 100_000, input: 0.5, output: 2.5 } },
  "claude-haiku-4-5": { input: 1, output: 5 },
};

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** All cache writes, both TTLs. */
  cacheWriteTokens: number;
  /** The part of cacheWriteTokens written with the 1-hour TTL, when the response says so. */
  cacheWrite1hTokens?: number;
}

export function priceFor(model: string): Price | undefined {
  if (PRICES[model]) return PRICES[model];
  // Suffixed and cloud ids: "claude-opus-5-5[1m]", "us.anthropic.claude-haiku-4-5-20251001-v1:0" (Bedrock),
  // "claude-haiku-4-5@20251001" (Vertex).
  const bare = model
    .replace(/^([a-z]{2,6}\.)?anthropic\./, "")
    .replace(/\[.*\]$/, "")
    .replace(/-v\d+(:\d+)?$/, "")
    .replace(/@(\d{8})$/, "-$1");
  if (PRICES[bare]) return PRICES[bare];
  // Only a date suffix (claude-haiku-4-5-20251001) maps to the base id; "claude-opus-5-9" is not opus-5.
  const dated = /^(.*)-\d{8}$/.exec(bare);
  return dated ? PRICES[dated[1] as string] : undefined;
}

/**
 * The rates for one request. Long-context tiers depend on the size of a single request's prompt, so pass the usage
 * of one exchange, not a run's total.
 */
function ratesFor(model: string, usage: TokenUsage): Required<Omit<Price, "longContext">> | undefined {
  const p = priceFor(model);
  if (!p) return undefined;
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  if (p.longContext && prompt > p.longContext.above) {
    const { input, output } = p.longContext;
    return { input, output, cacheRead: input * 0.1, cacheWrite: input * 1.25 };
  }
  return {
    input: p.input,
    output: p.output,
    cacheRead: p.cacheRead ?? p.input * 0.1,
    cacheWrite: p.cacheWrite ?? p.input * 1.25,
  };
}

/**
 * Cost with every input token at the uncached input price. Two runs of one task send nearly the same prompt, so a
 * replay often reads the prompt cache its recording just wrote and looks far cheaper than it would be. Comparing
 * this figure instead takes caching out of the comparison. It equals the billed cost when no cache was used.
 * Pass one request's usage: long-context tiers are chosen per request.
 */
export function cacheNeutralCostUsd(model: string, usage: TokenUsage): number | null {
  const p = ratesFor(model, usage);
  if (!p) return null;
  const input = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  return (input * p.input + usage.outputTokens * p.output) / 1_000_000;
}

/**
 * Estimated cost in USD, or null when the model is not in the price table. Pass one request's usage: long-context
 * tiers are chosen per request.
 */
export function costUsd(model: string, usage: TokenUsage): number | null {
  const p = ratesFor(model, usage);
  if (!p) return null;
  // 1-hour cache writes cost 2x input; the rest are 5-minute writes.
  const write1h = Math.min(usage.cacheWrite1hTokens ?? 0, usage.cacheWriteTokens);
  return (
    (usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      usage.cacheReadTokens * p.cacheRead +
      (usage.cacheWriteTokens - write1h) * p.cacheWrite +
      write1h * p.input * 2) /
    1_000_000
  );
}
