/**
 * Requests through the LLM gateway: text, images, and agents that work in a folder.
 *
 * The gateway runs Claude or Codex, so this machine needs neither CLI, only an address and a key.
 */

import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  GatewayAuthError,
  GatewayCancelledError,
  GatewayConnectionError,
  GatewayError,
  GatewayPermissionError,
  GatewayRateLimitError,
  GatewayTimeoutError,
} from './exceptions.js';
import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionUsage,
  ClaudeResponse,
  ClaudeStreamChunk,
  CustomLLMHandler,
  Message,
  ModelResponse,
  UsageInfo,
} from './types.js';

/** The gateway sends something at least every 10 seconds once a request is running. */
const SILENCE_MS = 60_000;

const ERRORS_BY_REASON: Record<string, typeof GatewayError | undefined> = {
  key_paused: GatewayPermissionError,
  subscription_limit: GatewayRateLimitError,
  provider_busy: GatewayRateLimitError,
  session_busy: GatewayRateLimitError,
  agent_budget_usd: GatewayRateLimitError,
  timeout: GatewayTimeoutError,
};
const IMAGE_TYPES: Record<string, string | undefined> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
/** Event fields whose name is different in TypeScript. */
const RENAMED: Record<string, string | undefined> = {
  exit_code: 'exitCode',
  session_id: 'sessionId',
  structured_output: 'structuredOutput',
};
const ERRORS_BY_STATUS: Record<number, typeof GatewayError | undefined> = {
  401: GatewayAuthError,
  403: GatewayPermissionError,
  429: GatewayRateLimitError,
  504: GatewayTimeoutError,
};

export interface GatewayClientOptions {
  /**
   * The gateway's address, such as `http://localhost:8000/v1`.
   * Defaults to `LLM_GATEWAY_BASE_URL` from the environment or `.env` file.
   */
  baseUrl?: string;
  /**
   * This project's key. Defaults to `LLM_GATEWAY_API_KEY` from the environment or `.env` file.
   */
  apiKey?: string;
  /**
   * A `.env` file with those two values. It wins over the environment.
   */
  envFile?: string;
}

export interface GatewayCompletionOptions {
  /**
   * A model name from the gateway, such as `claude-sonnet` or `codex-default`.
   */
  model: string;
  /**
   * System prompt instructions.
   */
  systemPrompt?: string;
  /**
   * JSON Schema for a JSON answer, returned as `structuredOutput`.
   */
  jsonSchema?: string | Record<string, unknown>;
  /**
   * Reasoning effort.
   */
  effort?: 'low' | 'medium' | 'high';
  /**
   * PNG, JPEG, GIF or WebP files on this machine, in order.
   */
  images?: string[];
  /**
   * Longest time for the whole answer in milliseconds. The key has its own limit too.
   */
  timeoutMs?: number;
  /**
   * Cancels the request, which also stops Claude or Codex.
   */
  signal?: AbortSignal;
}

export interface GatewayImageOptions {
  /**
   * A model name from the gateway. Defaults to `codex-image`.
   */
  model?: string;
  /**
   * A wish, such as `1024x1536`. The answer has the real size.
   */
  size?: string;
  /**
   * Longest time until the image is there, in milliseconds. The key has its own limit too.
   */
  timeoutMs?: number;
  /**
   * Cancels the request, which also stops Codex.
   */
  signal?: AbortSignal;
}

/** An image that the gateway made. */
export interface GatewayImage {
  data: Buffer;
  /** `image/png`, `image/jpeg` or `image/webp`. */
  mediaType: string;
  width: number;
  height: number;
  durationMs: number;
  usage: UsageInfo;
}

export interface GatewayAgentOptions {
  /**
   * A model name from the gateway, such as `claude-sonnet` or `codex-default`.
   */
  model: string;
  /**
   * A folder's name in the gateway's configuration, such as `my-site`.
   */
  folder: string;
  /**
   * What the agent may do there: `read` (the default), `edit` or `full`. The key sets the most.
   */
  permission?: 'read' | 'edit' | 'full';
  /**
   * Continues an earlier run of this key in the same folder.
   */
  sessionId?: string;
  /**
   * Which of the CLI's own settings it reads: `none` (the default), `project` or `all`.
   */
  settings?: 'none' | 'project' | 'all';
  /**
   * Allows web search and fetching pages, if the key does.
   */
  web?: boolean;
  /**
   * MCP server names from the gateway's configuration.
   */
  mcpServers?: string[];
  /**
   * PNG, JPEG, GIF or WebP files on this machine.
   */
  images?: string[];
  /**
   * Options for the CLI itself, if the key allows them.
   */
  extraArgs?: string[];
  /**
   * Reasoning effort.
   */
  effort?: 'low' | 'medium' | 'high';
  /**
   * JSON Schema for a JSON answer, returned as `structuredOutput`.
   */
  jsonSchema?: string | Record<string, unknown>;
  /**
   * Longest time for the whole run in milliseconds. The key has its own limit too.
   */
  timeoutMs?: number;
  /**
   * Cancels the run, which also stops Claude or Codex and the commands they started.
   */
  signal?: AbortSignal;
}

/**
 * One thing an agent did during a gateway run. Only the fields of its type are set:
 *
 * - `start`: `sessionId`.
 * - `text`, `thinking`: `text`.
 * - `command`: `command`, `exitCode`, `output`.
 * - `file_change`: `path` inside the folder, `kind` (`add` or `update`).
 * - `tool`: any other tool; `name`, `input`, `output`.
 * - `denied`: the level did not allow it; `name`, `message`.
 * - `other`: something else the CLI reported; see `raw`.
 * - `done`: last in a stream; `text` is the final answer, with `sessionId`, `usage` and
 *   `structuredOutput`.
 */
export interface AgentEvent {
  type: string;
  text?: string;
  command?: string;
  exitCode?: number | null;
  output?: string;
  path?: string;
  kind?: string;
  name?: string;
  input?: unknown;
  message?: string;
  sessionId?: string;
  usage?: UsageInfo;
  structuredOutput?: unknown;
  /** The CLI's own message. */
  raw?: Record<string, unknown>;
}

/** A finished gateway agent run. */
export interface AgentRun {
  content: string;
  /** Pass it as `sessionId` to continue. */
  sessionId?: string;
  durationMs: number;
  usage: UsageInfo;
  events: AgentEvent[];
  structuredOutput?: unknown;
  raw: Record<string, unknown>;
}

type StopOptions = Pick<GatewayCompletionOptions, 'timeoutMs' | 'signal'>;
type GatewayUsage = ChatCompletionUsage & { prompt_tokens_details?: { cached_tokens?: number } };
interface ImageEvent {
  type: string;
  b64_json: string;
  output_format: string;
  width: number;
  height: number;
  usage: {
    input_tokens: number;
    output_tokens: number;
    total_tokens: number;
    input_tokens_details?: { cached_tokens?: number };
    total_cost_usd?: number;
  };
}

/**
 * Calls the gateway with one address and key.
 *
 * Nothing is retried automatically, because a retry would use the subscription twice.
 */
export class GatewayClient {
  public readonly baseUrl: string;
  readonly #apiKey: string; // private to the runtime too, so logging a client does not show it

  constructor(options: GatewayClientOptions = {}) {
    const read = (file: string): Record<string, string> => {
      const values: Record<string, string> = {};
      dotenv.config({ path: path.resolve(file), processEnv: values, quiet: true });
      return values;
    };
    const sources = [options.envFile ? read(options.envFile) : {}, process.env, read('.env')];
    const setting = (given: string | undefined, name: string): string =>
      (given || sources.map((source) => source[name]).find(Boolean) || '').trim();

    this.baseUrl = setting(options.baseUrl, 'LLM_GATEWAY_BASE_URL').replace(/\/+$/, '');
    this.#apiKey = setting(options.apiKey, 'LLM_GATEWAY_API_KEY');
    if (!/^https?:\/\//.test(this.baseUrl)) {
      throw new GatewayError(
        "The gateway's address is missing. Set LLM_GATEWAY_BASE_URL in the project's .env file, " +
          'for example http://localhost:8000/v1.',
      );
    }
    // `fetch` would repeat a malformed key in its error message.
    if (!/^[!-~]+$/.test(this.#apiKey)) {
      throw new GatewayAuthError(
        "The gateway key is missing or malformed. Set LLM_GATEWAY_API_KEY in the project's .env " +
          'file. Make a key with `llm-gateway key create`.',
      );
    }
  }

  /**
   * Sends a prompt and returns the whole answer. `raw.model` names the model that answered.
   */
  public async completion(
    prompt: string | Message[],
    options: GatewayCompletionOptions,
  ): Promise<ClaudeResponse> {
    const started = Date.now();
    let content = '';
    let final: ClaudeStreamChunk | undefined;
    for await (const chunk of this.completionStream(prompt, options)) {
      content += chunk.text;
      final = chunk;
    }
    return {
      content,
      durationMs: Date.now() - started,
      usage: final?.usage ?? toUsageInfo(),
      structuredOutput: options.jsonSchema ? JSON.parse(content) : undefined,
      raw: final?.raw as Record<string, unknown>,
    };
  }

  /**
   * Sends a prompt and yields the answer as it is written. Leaving the loop stops the request.
   */
  public async *completionStream(
    prompt: string | Message[],
    options: GatewayCompletionOptions,
  ): AsyncGenerator<ClaudeStreamChunk, void, undefined> {
    const { model, systemPrompt, jsonSchema, effort, images } = options;
    const given = typeof prompt === 'string' ? [{ role: 'user', content: prompt }] : prompt;
    const messages = images?.length ? withImages(given, images) : given;
    const schema = typeof jsonSchema === 'string' ? JSON.parse(jsonSchema) : jsonSchema;
    const request = {
      model,
      messages: systemPrompt ? [{ role: 'system', content: systemPrompt }, ...messages] : messages,
      reasoning_effort: effort,
      response_format: schema && { type: 'json_schema', json_schema: { name: 'answer', schema } },
    };
    let raw: Partial<ChatCompletionChunk> = {};
    for await (const { id, model: answeredBy, choices, usage } of this.chunks(request, options)) {
      raw = { id, model: answeredBy, usage: usage ?? raw.usage };
      const text = choices[0]?.delta.content;
      if (text) yield { type: 'delta', text };
    }
    yield { type: 'final', text: '', usage: toUsageInfo(raw.usage), raw };
  }

  /**
   * Makes one image and waits for it.
   */
  public async image(prompt: string, options: GatewayImageOptions = {}): Promise<GatewayImage> {
    const started = Date.now();
    // Streaming brings keep-alives. Without them `fetch` gives up after 5 minutes by itself.
    const request = {
      model: options.model ?? 'codex-image',
      prompt,
      size: options.size,
      stream: true,
    };
    for await (const event of this.events('images/generations', request, options)) {
      if (event.type !== 'image_generation.completed') continue;
      const image = event as unknown as ImageEvent;
      return {
        data: Buffer.from(image.b64_json, 'base64'),
        mediaType: `image/${image.output_format}`,
        width: image.width,
        height: image.height,
        durationMs: Date.now() - started,
        usage: toUsageInfo({
          prompt_tokens: image.usage.input_tokens,
          prompt_tokens_details: image.usage.input_tokens_details,
          completion_tokens: image.usage.output_tokens,
          total_tokens: image.usage.total_tokens,
          total_cost_usd: image.usage.total_cost_usd,
        }),
      };
    }
    throw new GatewayConnectionError('The connection ended before the image did.');
  }

  /**
   * Lets an agent work in a folder and returns what it did.
   */
  public async agent(prompt: string, options: GatewayAgentOptions): Promise<AgentRun> {
    const started = Date.now();
    const events: AgentEvent[] = [];
    for await (const event of this.agentStream(prompt, options)) events.push(event);
    const end = events.pop() as AgentEvent;
    return {
      content: end.text ?? '',
      sessionId: end.sessionId,
      durationMs: Date.now() - started,
      usage: end.usage ?? toUsageInfo(),
      events: joined(events),
      structuredOutput: end.structuredOutput,
      raw: end.raw ?? {},
    };
  }

  /**
   * Yields each thing the agent does, as it happens. The last event has the type `done`.
   * Leaving the loop stops the run.
   */
  public async *agentStream(
    prompt: string,
    options: GatewayAgentOptions,
  ): AsyncGenerator<AgentEvent, void, undefined> {
    const { model, folder, jsonSchema, ...rest } = options;
    const schema = typeof jsonSchema === 'string' ? JSON.parse(jsonSchema) : jsonSchema;
    const request = {
      model,
      prompt,
      folder,
      permission: rest.permission,
      session_id: rest.sessionId,
      settings: rest.settings,
      web: rest.web || undefined,
      mcp_servers: rest.mcpServers?.length ? rest.mcpServers : undefined,
      images: rest.images?.length ? rest.images.map(toDataUrl) : undefined,
      extra_args: rest.extraArgs?.length ? rest.extraArgs : undefined,
      reasoning_effort: rest.effort,
      response_format: schema && { type: 'json_schema', json_schema: { name: 'answer', schema } },
      stream: true,
    };
    for await (const data of this.events('agent/runs', request, options)) {
      const event = toAgentEvent(data);
      yield event;
      if (event.type === 'done') return;
    }
    throw new GatewayConnectionError('The connection ended before the run did.');
  }

  /**
   * Sends a request in OpenAI's format and yields OpenAI's chunks.
   */
  public async *chunks(
    request: Record<string, unknown>,
    options: StopOptions = {},
  ): AsyncGenerator<ChatCompletionChunk, void, undefined> {
    const body = { ...request, stream: true, stream_options: { include_usage: true } };
    yield* this.events('chat/completions', body, options) as AsyncGenerator<ChatCompletionChunk>;
  }

  /**
   * Sends a request and yields each event the gateway sends, until `[DONE]`.
   */
  private async *events(
    where: string,
    body: Record<string, unknown>,
    { timeoutMs, signal }: StopOptions,
  ): AsyncGenerator<Record<string, unknown>, void, undefined> {
    const connection = new AbortController();
    let stopped: GatewayError | undefined;
    const stop = (error: GatewayError): void => {
      stopped ??= error;
      connection.abort();
    };
    const cancel = (): void => stop(new GatewayCancelledError('The request was cancelled.'));
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => stop(new GatewayTimeoutError('The answer took longer than `timeoutMs`.')),
            timeoutMs,
          );
    const notSilent = async <T>(step: Promise<T>): Promise<T> => {
      const silence = setTimeout(
        () => stop(new GatewayConnectionError('The gateway stopped answering.')),
        SILENCE_MS,
      );
      return step.finally(() => clearTimeout(silence));
    };

    let problem = `Cannot reach the gateway at ${this.baseUrl}. Is \`llm-gateway serve\` running?`;
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      const response = await notSilent(
        fetch(`${this.baseUrl}/${where}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.#apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          redirect: 'manual',
          signal: connection.signal,
        }),
      );
      problem = 'The connection to the gateway broke.';
      if (response.status !== 200 || !response.body) throw await this.refusal(response);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let unfinished = '';
      for (;;) {
        const { done, value } = await notSilent(reader.read());
        if (done) {
          throw new GatewayConnectionError('The connection ended before the answer did.');
        }
        const lines = (unfinished + decoder.decode(value, { stream: true })).split('\n');
        unfinished = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice('data:'.length).trim();
          if (data === '[DONE]') return;
          const event = JSON.parse(data);
          if (event.error) throw toError(event.error, undefined, undefined, event.session_id);
          yield event;
        }
      }
    } catch (error) {
      if (stopped) throw stopped;
      if (error instanceof GatewayError) throw error;
      throw Object.assign(new GatewayConnectionError(problem), { cause: error });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      connection.abort();
    }
  }

  private async refusal(response: Response): Promise<GatewayError> {
    const body = (await response.json().catch(() => undefined)) as
      { error?: { message: string; code: string }; session_id?: string } | undefined;
    if (!body?.error?.message) {
      return new GatewayError(
        `${this.baseUrl} did not answer like the gateway (HTTP ${response.status}). ` +
          'Its address ends with /v1.',
        { statusCode: response.status },
      );
    }
    const wait = response.headers.get('retry-after') ?? '';
    const retryAfter = /^\d+$/.test(wait) ? Number(wait) : undefined;
    return toError(body.error, response.status, retryAfter, body.session_id);
  }
}

function toError(
  error: { message: string; code: string },
  statusCode?: number,
  retryAfter?: number,
  sessionId?: string,
): GatewayError {
  const Kind = ERRORS_BY_REASON[error.code] ?? ERRORS_BY_STATUS[statusCode ?? 0] ?? GatewayError;
  return new Kind(error.message, { statusCode, reason: error.code, retryAfter, sessionId });
}

function toDataUrl(file: string): string {
  const mediaType = IMAGE_TYPES[path.extname(file).toLowerCase()];
  if (!mediaType) throw new Error(`${file} is not a PNG, JPEG, GIF or WebP image`);
  return `data:${mediaType};base64,${fs.readFileSync(path.resolve(file)).toString('base64')}`;
}

/** Adds the images to the last message, which must be the user's. */
function withImages(messages: Message[], images: string[]): object[] {
  const last = messages.at(-1);
  if (last?.role !== 'user') {
    throw new Error("`images` belong to a question, so the last message must be the user's");
  }
  const content: unknown = last.content; // OpenAI's format also allows a list of parts
  const parts = Array.isArray(content) ? content : [{ type: 'text', text: content }];
  const added = images.map((file) => ({ type: 'image_url', image_url: { url: toDataUrl(file) } }));
  return [...messages.slice(0, -1), { ...last, content: [...parts, ...added] }];
}

function toAgentEvent(data: Record<string, unknown>): AgentEvent {
  if (data.type === 'done') {
    const { type, content, session_id, usage, structured_output, ...raw } = data;
    return {
      type: type as string,
      text: (content as string | undefined) ?? '',
      sessionId: session_id as string | undefined,
      usage: toUsageInfo(usage as GatewayUsage | undefined),
      structuredOutput: structured_output,
      raw: { ...raw, content, session_id, usage, structured_output },
    };
  }
  const event: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(data)) {
    if (value !== null && value !== undefined) event[RENAMED[name] ?? name] = value;
  }
  return event as unknown as AgentEvent;
}

/** Joins the pieces of each message, as the gateway does when nothing is streamed. */
function joined(events: AgentEvent[]): AgentEvent[] {
  const result: AgentEvent[] = [];
  for (const event of events) {
    const last = result.at(-1);
    if (last && (event.type === 'text' || event.type === 'thinking') && event.type === last.type) {
      result[result.length - 1] = {
        type: event.type,
        text: (last.text ?? '') + (event.text ?? ''),
      };
    } else {
      result.push(event);
    }
  }
  return result;
}

/** Reads OpenAI's usage format, whose prompt tokens include the cached ones. */
function toUsageInfo(usage?: GatewayUsage): UsageInfo {
  const inputTokens =
    (usage?.prompt_tokens ?? 0) - (usage?.prompt_tokens_details?.cached_tokens ?? 0);
  const outputTokens = usage?.completion_tokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    totalCostUsd: usage?.total_cost_usd ?? 0,
  };
}

/**
 * Creates a `GatewayClient`, for several calls with your own settings.
 */
export function createGatewayClient(options: GatewayClientOptions = {}): GatewayClient {
  return new GatewayClient(options);
}

/**
 * Asks the gateway for text and returns the whole answer.
 *
 * Usage:
 * ```typescript
 * import { gatewayCompletion } from '@santhoshdasari/claude-lite-llm-ts';
 *
 * const reply = await gatewayCompletion('Summarise this: ...', { model: 'claude-sonnet' });
 * console.log(reply.content);
 * ```
 */
export async function gatewayCompletion(
  prompt: string | Message[],
  options: GatewayCompletionOptions & GatewayClientOptions,
): Promise<ClaudeResponse> {
  return new GatewayClient(options).completion(prompt, options);
}

/**
 * Like `gatewayCompletion`, but yields the answer as it is written.
 *
 * Usage:
 * ```typescript
 * for await (const chunk of gatewayCompletionStream('Count 1 to 5', { model: 'claude-sonnet' })) {
 *   process.stdout.write(chunk.text);
 * }
 * ```
 */
export async function* gatewayCompletionStream(
  prompt: string | Message[],
  options: GatewayCompletionOptions & GatewayClientOptions,
): AsyncGenerator<ClaudeStreamChunk, void, undefined> {
  yield* new GatewayClient(options).completionStream(prompt, options);
}

/**
 * Makes one image with Codex. It takes about half a minute, sometimes several.
 *
 * Usage:
 * ```typescript
 * import fs from 'node:fs';
 * import { gatewayImage } from '@santhoshdasari/claude-lite-llm-ts';
 *
 * const image = await gatewayImage('A lighthouse at dusk, flat colours', { size: '1024x1536' });
 * fs.writeFileSync('lighthouse.png', image.data);
 * ```
 */
export async function gatewayImage(
  prompt: string,
  options: GatewayImageOptions & GatewayClientOptions = {},
): Promise<GatewayImage> {
  return new GatewayClient(options).image(prompt, options);
}

/**
 * Lets Claude or Codex work in one of the gateway's folders, and returns what it did.
 *
 * Usage:
 * ```typescript
 * import { gatewayAgent } from '@santhoshdasari/claude-lite-llm-ts';
 *
 * const run = await gatewayAgent('Find why the login test fails and fix it', {
 *   model: 'claude-sonnet',
 *   folder: 'my-site',
 *   permission: 'edit',
 * });
 * console.log(run.content);
 * ```
 */
export async function gatewayAgent(
  prompt: string,
  options: GatewayAgentOptions & GatewayClientOptions,
): Promise<AgentRun> {
  return new GatewayClient(options).agent(prompt, options);
}

/**
 * Like `gatewayAgent`, but yields each thing the agent does as it happens.
 *
 * Usage:
 * ```typescript
 * for await (const event of gatewayAgentStream('Add a test', { model, folder: 'my-site' })) {
 *   if (event.type === 'file_change') console.log('changed:', event.path);
 * }
 * ```
 */
export async function* gatewayAgentStream(
  prompt: string,
  options: GatewayAgentOptions & GatewayClientOptions,
): AsyncGenerator<AgentEvent, void, undefined> {
  yield* new GatewayClient(options).agentStream(prompt, options);
}

export interface GatewayProviderOptions extends GatewayClientOptions {
  /**
   * Optional GatewayClient instance to use.
   */
  client?: GatewayClient;
  /**
   * Provider name to strip from the model name (defaults to 'gateway').
   */
  providerPrefix?: string;
}

/**
 * LiteLLM custom provider that sends text requests to the LLM gateway.
 *
 * Usage:
 * ```typescript
 * litellm.registerProvider('gateway', new GatewayProvider());
 * await litellm.completion({ model: 'gateway/claude-sonnet', messages });
 * ```
 */
export class GatewayProvider implements CustomLLMHandler {
  public readonly client: GatewayClient;
  public readonly providerPrefix: string;

  constructor(options: GatewayProviderOptions = {}) {
    this.client = options.client ?? new GatewayClient(options);
    this.providerPrefix = options.providerPrefix ?? 'gateway';
  }

  public async completion(
    params: ChatCompletionRequest & { stream: true },
  ): Promise<AsyncIterable<ChatCompletionChunk>>;
  public async completion(
    params: ChatCompletionRequest & { stream?: false },
  ): Promise<ModelResponse>;
  public async completion(
    params: ChatCompletionRequest,
  ): Promise<ModelResponse | AsyncIterable<ChatCompletionChunk>>;
  public async completion(
    params: ChatCompletionRequest,
  ): Promise<ModelResponse | AsyncIterable<ChatCompletionChunk>> {
    const started = Date.now();
    const { system, stream, timeout, signal, ...request } = params;
    const prefix = `${this.providerPrefix}/`;
    if (request.model.startsWith(prefix)) request.model = request.model.slice(prefix.length);
    if (system) request.messages = [{ role: 'system', content: system }, ...request.messages];
    const chunks = this.client.chunks(request, {
      timeoutMs: timeout,
      signal: signal as AbortSignal | undefined,
    });
    if (stream) return chunks;

    let content = '';
    let last: ChatCompletionChunk | undefined;
    for await (const chunk of chunks) {
      content += chunk.choices[0]?.delta.content ?? '';
      last = chunk;
    }
    return {
      id: last?.id ?? '',
      object: 'chat.completion',
      created: last?.created ?? Math.floor(started / 1000),
      model: last?.model ?? params.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: last?.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      duration_ms: Date.now() - started,
    };
  }
}
