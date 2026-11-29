import type { LlmClient, LlmRequest } from "./llm.js";

export interface ModelPrice {
  inputPerMTokUsd: number;
  outputPerMTokUsd: number;
}

/**
 * Anthropic list prices per million tokens as of 2026-11 (standard, prompts up to
 * 100K tokens). Prices change: override any of them with `modelPrices` in settings.
 */
export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  "claude-haiku-5-5": { inputPerMTokUsd: 0.1, outputPerMTokUsd: 0.5 },
  "claude-sonnet-5-5": { inputPerMTokUsd: 2, outputPerMTokUsd: 10 },
  "claude-sonnet-5": { inputPerMTokUsd: 2, outputPerMTokUsd: 10 },
  "claude-opus-5-5": { inputPerMTokUsd: 4, outputPerMTokUsd: 20 },
  "claude-fable-5-2": { inputPerMTokUsd: 8, outputPerMTokUsd: 40 },
};

/** The cap would be exceeded, or cost cannot be known. The run must stop spending. */
export class CostCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CostCapError";
  }
}

/** Deliberately high so the cap is never crossed by a poor estimate. */
const TOKENS_PER_IMAGE = 2500;
const CHARS_PER_TOKEN = 3;

export function estimateInputTokens(request: Pick<LlmRequest, "system" | "user" | "images">): number {
  const text = Math.ceil((request.system.length + request.user.length) / CHARS_PER_TOKEN);
  return text + (request.images?.length ?? 0) * TOKENS_PER_IMAGE;
}

/**
 * Wraps a model client and enforces a dollar cap. Before every call it checks that
 * the worst case (estimated input plus the full `maxTokens` of output) still fits
 * under the cap; after the call it records the real usage the provider reports.
 */
export class CostMeter implements LlmClient {
  private spent = 0;
  private calls = 0;

  constructor(
    private readonly inner: LlmClient,
    private readonly capUsd: number,
    private readonly overrides: Record<string, ModelPrice> = {},
  ) {}

  get spentUsd(): number {
    return this.spent;
  }
  get callCount(): number {
    return this.calls;
  }
  get cap(): number {
    return this.capUsd;
  }

  private priceOf(model: string): ModelPrice {
    const price = this.overrides[model] ?? DEFAULT_PRICES[model];
    if (!price) {
      throw new CostCapError(`no price known for model "${model}", so the cost cap cannot be enforced (add it to modelPrices in settings)`);
    }
    return price;
  }

  async complete(request: LlmRequest): Promise<string> {
    const price = this.priceOf(request.model);
    const worstCase =
      (estimateInputTokens(request) * price.inputPerMTokUsd + request.maxTokens * price.outputPerMTokUsd) / 1_000_000;
    if (this.spent + worstCase > this.capUsd) {
      throw new CostCapError(
        `cost cap of $${this.capUsd.toFixed(2)} reached ($${this.spent.toFixed(4)} spent, next call could cost up to $${worstCase.toFixed(4)})`,
      );
    }
    let recorded = false;
    this.calls++;
    const reply = await this.inner.complete({
      ...request,
      onUsage: (usage) => {
        recorded = true;
        this.spent += (usage.inputTokens * price.inputPerMTokUsd + usage.outputTokens * price.outputPerMTokUsd) / 1_000_000;
        request.onUsage?.(usage);
      },
    });
    // A client that reports no usage is charged the worst case, never zero.
    if (!recorded) this.spent += worstCase;
    return reply;
  }
}
