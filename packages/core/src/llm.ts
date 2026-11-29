export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmError";
  }
}

export interface LlmImage {
  mediaType: "image/png" | "image/jpeg";
  /** Base64 without a data: prefix. */
  base64: string;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface LlmRequest {
  system: string;
  user: string;
  model: string;
  maxTokens: number;
  /** Shown to the model before the text. */
  images?: LlmImage[];
  /** Called with the token counts the provider reports, so cost can be tracked. */
  onUsage?: (usage: LlmUsage) => void;
}

/** The only thing the harness needs from a model: text in, text out. */
export interface LlmClient {
  complete(request: LlmRequest): Promise<string>;
}

export interface AnthropicClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** Injected in tests. */
  fetchImpl?: typeof fetch;
}

function content(request: LlmRequest): string | object[] {
  if (!request.images?.length) return request.user;
  return [
    ...request.images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.base64 } })),
    { type: "text", text: request.user },
  ];
}

/** Minimal client for the Anthropic Messages API. The API key is never logged or included in errors. */
export class AnthropicClient implements LlmClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AnthropicClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async complete(request: LlmRequest): Promise<string> {
    const response = await this.fetchImpl(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: request.model,
        max_tokens: request.maxTokens,
        system: request.system,
        messages: [{ role: "user", content: content(request) }],
      }),
    });

    if (!response.ok) {
      let detail = "";
      try {
        const body = (await response.json()) as { error?: { message?: string } };
        detail = body.error?.message ? `: ${body.error.message}` : "";
      } catch {
        // body was not JSON
      }
      throw new LlmError(`Model request failed with HTTP ${response.status}${detail}`);
    }

    const data = (await response.json()) as {
      content?: { type: string; text?: string }[];
      usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
    };
    if (data.usage && request.onUsage) {
      request.onUsage({
        inputTokens: (data.usage.input_tokens ?? 0) + (data.usage.cache_creation_input_tokens ?? 0) + (data.usage.cache_read_input_tokens ?? 0),
        outputTokens: data.usage.output_tokens ?? 0,
      });
    }
    const text = (data.content ?? [])
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
    if (!text) throw new LlmError("Model returned no text");
    return text;
  }
}

/** Parse the first JSON object found in a model reply, tolerating prose or code fences around it. */
export function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new LlmError("Model reply did not contain a JSON object");
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    throw new LlmError(`Model reply was not valid JSON (${(error as Error).message})`);
  }
}
