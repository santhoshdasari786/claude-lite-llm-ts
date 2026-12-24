import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClaudeError,
  GatewayAuthError,
  GatewayCancelledError,
  GatewayClient,
  GatewayConnectionError,
  GatewayError,
  GatewayPermissionError,
  GatewayProvider,
  GatewayRateLimitError,
  GatewayTimeoutError,
  LiteLLMManager,
  createGatewayClient,
  gatewayAgent,
  gatewayAgentStream,
  gatewayCompletion,
  gatewayCompletionStream,
  gatewayImage,
  type AgentEvent,
} from './index.js';

const KEY = 'sk-gw-test-secret';
const model = 'claude-sonnet';
const usage = {
  prompt_tokens: 13,
  completion_tokens: 5,
  total_tokens: 18,
  prompt_tokens_details: { cached_tokens: 3 },
  total_cost_usd: 0.01,
};

const chunk = (text?: string, fields: object = {}) => ({
  id: 'chatcmpl-1',
  created: 1,
  model: 'claude/sonnet',
  choices: text === undefined ? [] : [{ index: 0, delta: { content: text }, finish_reason: null }],
  ...fields,
});
const problem = (code: string, message = 'Something is wrong.') => ({ error: { message, code } });
const asEvent = (data: object) => `data: ${JSON.stringify(data)}\n\n`;

/** A local server that speaks the gateway's format. Ends in silence if `hang` is set. */
class FakeGateway {
  public events: (object | string | Buffer)[] = [chunk('Hello'), ': alive\n\n', chunk(' world')];
  public ending: (object | string)[] = [chunk(undefined, { usage }), 'data: [DONE]\n\n'];
  public hang = false;
  public refusal?: { status: number; body: string; headers?: Record<string, string> };
  public requests: Record<string, unknown>[] = [];
  public keys: (string | undefined)[] = [];
  public left = false;
  public readonly server = http.createServer(async (request, response) => {
    this.keys.push(request.headers.authorization?.replace('Bearer ', ''));
    let body = '';
    for await (const part of request) body += part;
    this.requests.push({ path: request.url, ...JSON.parse(body) });
    if (this.refusal) {
      response.writeHead(this.refusal.status, this.refusal.headers).end(this.refusal.body);
      return;
    }
    response.on('close', () => (this.left = !response.writableFinished));
    for (const step of this.hang ? this.events : [...this.events, ...this.ending]) {
      response.write(Buffer.isBuffer(step) || typeof step === 'string' ? step : asEvent(step));
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (!this.hang) response.end();
  });

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }
}

let fake: FakeGateway;
let folder: string;

beforeEach(async () => {
  fake = new FakeGateway();
  await once(fake.server.listen(0, '127.0.0.1'), 'listening');
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-'));
  vi.spyOn(process, 'cwd').mockReturnValue(folder);
  vi.stubEnv('LLM_GATEWAY_BASE_URL', fake.url);
  vi.stubEnv('LLM_GATEWAY_API_KEY', KEY);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fake.server.closeAllConnections();
  fake.server.close();
  fs.rmSync(folder, { recursive: true });
});

const failure = async (call: Promise<unknown>): Promise<GatewayError> =>
  call.then(
    () => expect.unreachable('the call should fail'),
    (error) => error,
  );

describe('gatewayCompletion', () => {
  it('answers the short call', async () => {
    const reply = await gatewayCompletion('Summarise this', { model });
    expect(reply.content).toBe('Hello world');
    expect(reply.raw?.model).toBe('claude/sonnet');
    expect(reply.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      totalCostUsd: 0.01,
    });
    expect(fake.keys).toEqual([KEY]);
    expect(fake.requests[0]).toMatchObject({
      path: '/v1/chat/completions',
      messages: [{ role: 'user', content: 'Summarise this' }],
    });
  });

  it('sends every option', async () => {
    fake.events = [chunk('{"answer": 42}')];
    const jsonSchema = { type: 'object', properties: { answer: { type: 'integer' } } };
    const options = { model: 'codex-default', systemPrompt: 'Be brief', effort: 'low' } as const;
    const messages = [{ role: 'user', content: '6x7' }];
    for (const schema of [jsonSchema, JSON.stringify(jsonSchema)]) {
      const reply = await gatewayCompletion(messages, { ...options, jsonSchema: schema });
      expect(reply.structuredOutput).toEqual({ answer: 42 });
    }
    expect(fake.requests[1]).toEqual(fake.requests[0]);
    expect(fake.requests[0]).toMatchObject({
      model: 'codex-default',
      reasoning_effort: 'low',
      messages: [{ role: 'system', content: 'Be brief' }, ...messages],
      response_format: { type: 'json_schema', json_schema: { schema: jsonSchema } },
    });
  });

  it('streams', async () => {
    const chunks = [];
    for await (const part of gatewayCompletionStream('hi', { model })) chunks.push(part);
    expect(chunks.map((c) => [c.type, c.text])).toEqual([
      ['delta', 'Hello'],
      ['delta', ' world'],
      ['final', ''],
    ]);
    expect(chunks.at(-1)?.usage?.outputTokens).toBe(5);
  });

  it('keeps unusual characters that arrive in pieces', async () => {
    const text = 'a\u2028b\x85c\u2029 données 日本 🎉';
    fake.events = [...Buffer.from(asEvent(chunk(text)))].map((byte) => Buffer.from([byte]));
    expect((await gatewayCompletion('hi', { model })).content).toBe(text);
  });
});

describe('settings', () => {
  beforeEach(() => {
    vi.stubEnv('LLM_GATEWAY_BASE_URL', undefined);
    vi.stubEnv('LLM_GATEWAY_API_KEY', undefined);
  });

  it("come from the project's .env file, the environment or the arguments", async () => {
    const envFile = path.join(folder, '.env');
    fs.writeFileSync(envFile, `LLM_GATEWAY_BASE_URL=${fake.url}/\nLLM_GATEWAY_API_KEY=file\n`);
    await gatewayCompletion('hi', { model });
    expect(process.env.LLM_GATEWAY_API_KEY).toBeUndefined();
    vi.stubEnv('LLM_GATEWAY_API_KEY', 'environment');
    await gatewayCompletion('hi', { model });
    await gatewayCompletion('hi', { model, envFile });
    await gatewayCompletion('hi', { model, apiKey: 'argument' });
    expect(fake.keys).toEqual(['file', 'environment', 'file', 'argument']);
  });

  it('say what to do when they are missing', () => {
    expect(() => new GatewayClient()).toThrow(/LLM_GATEWAY_BASE_URL/);
    expect(() => new GatewayClient({ baseUrl: 'localhost:8000/v1' })).toThrow(/BASE_URL/);
    expect(() => new GatewayClient({ baseUrl: fake.url })).toThrow(/llm-gateway key create/);
  });

  it('never show the key', () => {
    for (const apiKey of ['sk-gw-a\nb', 'sk-gw-é', 'sk-gw a']) {
      expect(() => new GatewayClient({ baseUrl: fake.url, apiKey })).toThrow(
        expect.objectContaining({ message: expect.not.stringContaining('sk-gw') }),
      );
    }
    const client = createGatewayClient({ baseUrl: fake.url, apiKey: KEY });
    expect(inspect(client, { showHidden: true }) + JSON.stringify(client)).not.toContain(KEY);
  });
});

describe('errors', () => {
  it.each([
    [401, 'invalid_api_key', GatewayAuthError],
    [403, 'model_not_allowed', GatewayPermissionError],
    [403, 'key_paused', GatewayPermissionError],
    [429, 'requests_per_day', GatewayRateLimitError],
    [503, 'provider_busy', GatewayRateLimitError],
    [503, 'subscription_limit', GatewayRateLimitError],
    [504, 'timeout', GatewayTimeoutError],
    [404, 'model_not_found', GatewayError],
    [502, 'provider_error', GatewayError],
  ])('%i %s', async (status, reason, kind) => {
    const body = JSON.stringify(problem(reason, 'Read me.'));
    fake.refusal = { status, body, headers: { 'retry-after': '42' } };
    const error = await failure(gatewayCompletion('hi', { model }));
    expect(error.constructor).toBe(kind);
    expect(error).toBeInstanceOf(ClaudeError);
    expect(error.name).toBe(kind.name);
    expect(error).toMatchObject({ message: 'Read me.', statusCode: status, reason });
    expect(error.retryAfter).toBe(42);
    expect(fake.requests).toHaveLength(1); // nothing is retried
  });

  it('explain an address without /v1', async () => {
    fake.refusal = { status: 404, body: '{"detail":"Not Found"}' };
    const error = await failure(gatewayCompletion('hi', { model }));
    expect(error.message).toContain('ends with /v1');
  });

  it('replace an answer that breaks off', async () => {
    fake.ending = [problem('key_paused')];
    expect(await failure(gatewayCompletion('hi', { model }))).toBeInstanceOf(
      GatewayPermissionError,
    );
    fake.ending = [];
    const error = await failure(gatewayCompletion('hi', { model }));
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect(error.message).toContain('before the answer did');
  });

  it('say when no gateway is running', async () => {
    const error = await failure(
      gatewayCompletion('hi', { model, baseUrl: 'http://127.0.0.1:9/v1' }),
    );
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect(error.message).toContain('llm-gateway serve');
  });
});

describe('stopping early', () => {
  beforeEach(() => {
    fake.hang = true;
  });
  const gatewayNoticed = () => vi.waitFor(() => expect(fake.left).toBe(true), 5000);

  it('by timeout', async () => {
    const error = await failure(gatewayCompletion('hi', { model, timeoutMs: 200 }));
    expect(error).toBeInstanceOf(GatewayTimeoutError);
    await gatewayNoticed();
  });

  it('by leaving the loop', async () => {
    for await (const part of gatewayCompletionStream('hi', { model })) {
      expect(part.text).toBe('Hello');
      break;
    }
    await gatewayNoticed();
  });

  it('by signal, before and during the answer', async () => {
    const before = gatewayCompletion('hi', { model, signal: AbortSignal.abort() });
    expect(await failure(before)).toBeInstanceOf(GatewayCancelledError);
    expect(fake.requests).toHaveLength(0);

    const controller = new AbortController();
    const during = failure(gatewayCompletion('hi', { model, signal: controller.signal }));
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    controller.abort();
    expect(await during).toBeInstanceOf(GatewayCancelledError);
    await gatewayNoticed();
  });

  it('when the gateway goes silent', async () => {
    const stream = gatewayCompletionStream('hi', { model });
    await stream.next();
    await stream.next();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const next = failure(stream.next());
    await vi.advanceTimersByTimeAsync(59_000);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await next).message).toContain('stopped answering');
  });
});

describe('GatewayProvider', () => {
  const messages = [{ role: 'user', content: 'hi' }];
  let litellm: LiteLLMManager;

  beforeEach(() => {
    litellm = new LiteLLMManager();
    litellm.registerProvider('gateway', new GatewayProvider());
  });

  it('answers and streams', async () => {
    const reply = await litellm.completion({
      model: 'gateway/claude/sonnet',
      messages,
      system: 'Be brief',
    });
    expect(reply.choices[0]?.message.content).toBe('Hello world');
    expect(reply).toMatchObject({ id: 'chatcmpl-1', model: 'claude/sonnet', usage });
    expect(fake.requests[0]).toMatchObject({
      model: 'claude/sonnet', // only "gateway/" is removed
      messages: [{ role: 'system', content: 'Be brief' }, ...messages],
    });

    let text = '';
    for await (const part of await litellm.completion({
      model: 'gateway/claude-sonnet',
      messages,
      stream: true,
    })) {
      text += part.choices[0]?.delta.content ?? '';
    }
    expect(text).toBe('Hello world');
  });

  it('lets the gateway refuse what it cannot do', async () => {
    fake.refusal = {
      status: 400,
      body: JSON.stringify(problem('invalid_request', 'tools is not supported')),
    };
    const tools = [{ type: 'function' as const, function: { name: 'f' } }];
    const error = await failure(litellm.completion({ model: 'gateway/m', messages, tools }));
    expect(error.message).toBe('tools is not supported');
    expect(fake.requests[0]?.tools).toEqual(tools);
  });
});

const step = (type: string, data: object = {}) => ({ type, ...data, raw: { cli: type } });
const done = (content = 'Fixed it.', fields: object = {}) => ({
  type: 'done',
  id: 'agent-1',
  object: 'agent.run',
  model: 'claude/sonnet',
  content,
  session_id: 's1',
  usage,
  ...fields,
});
const agentRun = [
  step('start', { session_id: 's1' }),
  ': keep-alive\n\n',
  step('text', { text: 'Let me ' }),
  step('text', { text: 'look.' }),
  step('command', { command: 'npm test', exit_code: 1, output: '1 failed' }),
  step('file_change', { path: 'src/login.ts', kind: 'update' }),
  step('tool', { name: 'WebSearch', input: { query: 'x' }, output: 'found' }),
  step('denied', { name: 'Bash', message: 'not allowed' }),
  step('text', { text: 'Fixed it.' }),
];
const usageInfo = { inputTokens: 10, outputTokens: 5, totalTokens: 15, totalCostUsd: 0.01 };
const agent = { model, folder: 'my-site' };

describe('gatewayAgent', () => {
  beforeEach(() => {
    fake.events = [...agentRun];
    fake.ending = [done(), 'data: [DONE]\n\n'];
  });

  it("runs the guide's example", async () => {
    const run = await gatewayAgent('Find why the login test fails and fix it', {
      model: 'claude-sonnet',
      folder: 'my-site',
      permission: 'edit',
    });
    expect(fake.requests).toEqual([
      {
        path: '/v1/agent/runs',
        model: 'claude-sonnet',
        prompt: 'Find why the login test fails and fix it',
        folder: 'my-site',
        permission: 'edit',
        stream: true,
      },
    ]);
    expect(fake.keys).toEqual([KEY]);
    expect([run.content, run.sessionId, run.usage]).toEqual(['Fixed it.', 's1', usageInfo]);
    expect(run.raw.id).toBe('agent-1');
    expect(run.events).toEqual([
      { type: 'start', sessionId: 's1', raw: { cli: 'start' } },
      { type: 'text', text: 'Let me look.' },
      {
        type: 'command',
        command: 'npm test',
        exitCode: 1,
        output: '1 failed',
        raw: { cli: 'command' },
      },
      { type: 'file_change', path: 'src/login.ts', kind: 'update', raw: { cli: 'file_change' } },
      {
        type: 'tool',
        name: 'WebSearch',
        input: { query: 'x' },
        output: 'found',
        raw: { cli: 'tool' },
      },
      { type: 'denied', name: 'Bash', message: 'not allowed', raw: { cli: 'denied' } },
      { type: 'text', text: 'Fixed it.', raw: { cli: 'text' } },
    ]);
  });

  it('sends every option', async () => {
    fake.ending = [done('{"a": 1}', { structured_output: { a: 1 } }), 'data: [DONE]\n\n'];
    fs.writeFileSync(path.join(folder, 'screen.png'), 'png');
    const run = await createGatewayClient().agent('Continue', {
      model: 'codex-default',
      folder: 'my-site',
      permission: 'full',
      sessionId: 's1',
      settings: 'project',
      web: true,
      mcpServers: ['github'],
      images: ['screen.png', path.join(folder, 'screen.png')],
      extraArgs: ['--add-dir', '/x'],
      effort: 'high',
      jsonSchema: '{"type": "object"}',
      timeoutMs: 60_000,
    });
    const picture = 'data:image/png;base64,cG5n';
    expect(fake.requests[0]).toEqual({
      path: '/v1/agent/runs',
      model: 'codex-default',
      prompt: 'Continue',
      folder: 'my-site',
      permission: 'full',
      session_id: 's1',
      settings: 'project',
      web: true,
      mcp_servers: ['github'],
      images: [picture, picture],
      extra_args: ['--add-dir', '/x'],
      reasoning_effort: 'high',
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'answer', schema: { type: 'object' } },
      },
      stream: true,
    });
    expect(run.structuredOutput).toEqual({ a: 1 });
  });

  it('reads only images', async () => {
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'x');
    const notes = await failure(gatewayAgent('x', { ...agent, images: ['notes.txt'] }));
    expect(notes.message).toContain('notes.txt is not a PNG, JPEG, GIF or WebP image');
    const missing = await failure(gatewayAgent('x', { ...agent, images: ['missing.png'] }));
    expect(missing.message).toContain('missing.png');
    expect(fake.requests).toEqual([]);
  });

  it('streams', async () => {
    const events: AgentEvent[] = [];
    for await (const event of gatewayAgentStream('x', agent)) events.push(event);
    expect(events.map((e) => e.type).slice(-3)).toEqual(['denied', 'text', 'done']);
    expect(events.filter((e) => e.type === 'text').map((e) => e.text)).toEqual([
      'Let me ',
      'look.',
      'Fixed it.',
    ]);
    expect(events.at(-1)).toMatchObject({ text: 'Fixed it.', sessionId: 's1', usage: usageInfo });
  });

  it.each([
    ['timeout', GatewayTimeoutError],
    ['agent_budget_usd', GatewayRateLimitError],
  ])(
    'keeps the session of a run that stops with %s, so that it can be continued',
    async (reason, kind) => {
      fake.ending = [{ type: 'error', session_id: 's1', ...problem(reason, 'Stopped early.') }];
      const error = await failure(gatewayAgent('x', agent));
      expect(error.constructor).toBe(kind);
      expect(error).toMatchObject({ message: 'Stopped early.', reason, sessionId: 's1' });
    },
  );

  it.each([
    [429, 'agent_budget_usd', GatewayRateLimitError],
    [409, 'session_busy', GatewayRateLimitError],
    [404, 'session_not_found', GatewayError],
    [403, 'folder_not_allowed', GatewayPermissionError],
    [403, 'permission_not_allowed', GatewayPermissionError],
  ])('refuses with %i %s', async (status, reason, kind) => {
    const body = status === 429 ? { ...problem(reason), session_id: 's1' } : problem(reason);
    fake.refusal = { status, body: JSON.stringify(body) };
    const error = await failure(gatewayAgent('x', agent));
    expect(error.constructor).toBe(kind);
    expect(error).toMatchObject({ statusCode: status, reason });
    expect(error.sessionId).toBe(status === 429 ? 's1' : undefined);
  });

  it('notices a connection that ends before the run', async () => {
    fake.ending = ['data: [DONE]\n\n'];
    const error = await failure(gatewayAgent('x', agent));
    expect(error).toBeInstanceOf(GatewayConnectionError);
    expect(error.message).toContain('before the run did');
  });

  it('stops the run when the loop is left or the signal fires', async () => {
    fake.hang = true;
    for await (const event of gatewayAgentStream('x', agent)) {
      expect(event.type).toBe('start');
      break;
    }
    await vi.waitFor(() => expect(fake.left).toBe(true), 5000);
    fake.left = false;
    const controller = new AbortController();
    const during = failure(gatewayAgent('x', { ...agent, signal: controller.signal }));
    await vi.waitFor(() => expect(fake.requests).toHaveLength(2));
    controller.abort();
    expect(await during).toBeInstanceOf(GatewayCancelledError);
    await vi.waitFor(() => expect(fake.left).toBe(true), 5000);
  });
});

describe('images in a question', () => {
  const picture = (data: string) => ({
    type: 'image_url',
    image_url: { url: `data:image/png;base64,${Buffer.from(data).toString('base64')}` },
  });

  it('are sent in order after the text of the last message', async () => {
    fs.writeFileSync(path.join(folder, 'a.png'), 'a');
    fs.writeFileSync(path.join(folder, 'b.PNG'), 'b');
    const file = (name: string) => path.join(folder, name);
    const images = [file('b.PNG'), file('a.png')];
    const messages = [
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'Yes?' },
      { role: 'user', content: 'Compare' },
    ];
    await gatewayCompletion('Compare', { model, images });
    await gatewayCompletion(messages, { model, images, systemPrompt: 'Be brief' });
    const asked = {
      role: 'user',
      content: [{ type: 'text', text: 'Compare' }, picture('b'), picture('a')],
    };
    expect(fake.requests[0]?.messages).toEqual([asked]);
    expect(fake.requests[1]?.messages).toEqual([
      { role: 'system', content: 'Be brief' },
      ...messages.slice(0, 2),
      asked,
    ]);
    expect(messages[2]).toEqual({ role: 'user', content: 'Compare' });

    await gatewayCompletion('Compare', { model, images: [] });
    expect(fake.requests[2]?.messages).toEqual([{ role: 'user', content: 'Compare' }]);
  });

  it('must be images, and belong to a question', async () => {
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'x');
    const notes = await failure(gatewayCompletion('x', { model, images: ['notes.txt'] }));
    expect(notes.message).toContain('notes.txt is not a PNG, JPEG, GIF or WebP image');
    const answer = [{ role: 'assistant', content: 'x' }];
    const misplaced = await failure(gatewayCompletion(answer, { model, images: ['a.png'] }));
    expect(misplaced.message).toContain('last message');
    expect(fake.requests).toEqual([]);
  });
});

describe('gatewayImage', () => {
  const made = (data: Buffer) => ({
    type: 'image_generation.completed',
    b64_json: data.toString('base64'),
    output_format: 'png',
    width: 1024,
    height: 1536,
    usage: {
      input_tokens: 13,
      output_tokens: 5,
      total_tokens: 18,
      input_tokens_details: { cached_tokens: 3 },
    },
  });

  beforeEach(() => {
    fake.events = [': keep-alive\n\n'];
    fake.ending = [made(Buffer.from('picture')), 'data: [DONE]\n\n'];
  });

  it('returns the image', async () => {
    const image = await gatewayImage('A lighthouse', { size: '1024x1536' });
    expect(image.data.toString()).toBe('picture');
    expect(image).toMatchObject({
      mediaType: 'image/png',
      width: 1024,
      height: 1536,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, totalCostUsd: 0 },
    });
    await gatewayImage('A lighthouse', { model: 'my-images' });
    expect(fake.requests).toEqual([
      {
        path: '/v1/images/generations',
        model: 'codex-image',
        prompt: 'A lighthouse',
        size: '1024x1536',
        stream: true,
      },
      { path: '/v1/images/generations', model: 'my-images', prompt: 'A lighthouse', stream: true },
    ]);
  });

  it('reads a large image', async () => {
    const data = Buffer.alloc(20 * 1024 * 1024, 'large');
    fake.ending = [made(data), 'data: [DONE]\n\n'];
    expect((await gatewayImage('x')).data.equals(data)).toBe(true);
  });

  it('reports every failure once, and never tries again', async () => {
    fake.ending = [problem('image_not_generated', 'Codex made no image.')];
    const none = await failure(gatewayImage('x'));
    expect(none).toMatchObject({ message: 'Codex made no image.', reason: 'image_not_generated' });
    fake.ending = ['data: [DONE]\n\n'];
    expect((await failure(gatewayImage('x'))).message).toContain('before the image did');
    fake.refusal = {
      status: 429,
      body: JSON.stringify(problem('images_per_day')),
      headers: { 'retry-after': '60' },
    };
    const refused = await failure(gatewayImage('x'));
    expect(refused).toBeInstanceOf(GatewayRateLimitError);
    expect(refused).toMatchObject({ reason: 'images_per_day', retryAfter: 60 });
    expect(fake.requests).toHaveLength(3);
  });

  it('stops the gateway by timeout or signal', async () => {
    fake.hang = true;
    const late = await failure(gatewayImage('x', { timeoutMs: 200 }));
    expect(late).toBeInstanceOf(GatewayTimeoutError);
    await vi.waitFor(() => expect(fake.left).toBe(true), 5000);
    fake.left = false;
    const controller = new AbortController();
    const during = failure(gatewayImage('x', { signal: controller.signal }));
    await vi.waitFor(() => expect(fake.requests).toHaveLength(2));
    controller.abort();
    expect(await during).toBeInstanceOf(GatewayCancelledError);
    await vi.waitFor(() => expect(fake.left).toBe(true), 5000);
  });
});
