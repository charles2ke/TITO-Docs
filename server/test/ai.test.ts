import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { AiService, cleanCopilotText, unfence } from '../ai.ts';
import { loadAiConfig, type AiConfig } from '../config.ts';
import { HttpError } from '../http.ts';
import { Client, startTestServer, type TestServer } from './helpers.ts';

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

/** A stand-in for the providers' APIs, answering like each of them does. */
let mock: Server;
let mockUrl: string;
let seen: Seen[] = [];
let failWith: number | null = null;
let tokenRefreshes = 0;
let anthropicResponse: unknown = {
  stop_reason: 'end_turn',
  content: [{ type: 'text', text: 'Claude ' }, { type: 'text', text: 'says hi' }],
};

const reply = (path: string, body: string): unknown => {
  if (path === '/openai/chat/completions') return { choices: [{ message: { role: 'assistant', content: 'OpenAI says hi' } }] };
  if (path === '/anthropic/messages') return anthropicResponse;
  if (path.startsWith('/gemini/models/')) {
    return { candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: '```markdown\nGemini says hi\n```' }] } }] };
  }
  if (path === '/graph/copilot/conversations') return { id: 'conv-1', state: 'active' };
  if (path === '/graph/copilot/conversations/conv-1/chat') {
    const prompt = (JSON.parse(body) as { message: { text: string } }).message.text;
    return { id: 'conv-1', messages: [{ text: prompt }, { text: 'Copilot says hi to <Person>Maria</Person>[^1^]' }] };
  }
  if (path === '/login/tenant-1/oauth2/v2.0/token') {
    tokenRefreshes++;
    return { access_token: `graph-token-${tokenRefreshes}`, refresh_token: `refresh-${tokenRefreshes + 1}`, expires_in: 3600 };
  }
  return null;
};

let server: TestServer;
let alice: Client;

before(async () => {
  mock = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const path = req.url ?? '';
      seen.push({ method: req.method ?? '', path, headers: req.headers, body });
      const data = reply(path, body);
      if (failWith || !data) {
        res.writeHead(failWith ?? 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Incorrect API key provided: sk-secret' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    });
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  mockUrl = `http://127.0.0.1:${(mock.address() as AddressInfo).port}`;

  const ai: AiConfig = {
    openai: { apiKey: 'sk-openai', model: 'gpt-test', baseUrl: `${mockUrl}/openai` },
    anthropic: { apiKey: 'sk-anthropic', model: 'claude-test', baseUrl: `${mockUrl}/anthropic` },
    gemini: { apiKey: 'gemini-key', model: 'gemini-test', baseUrl: `${mockUrl}/gemini` },
    m365: {
      allowedUserIds: [],
      refreshToken: 'refresh-1',
      tenantId: 'tenant-1',
      clientId: 'client-1',
      graphUrl: `${mockUrl}/graph`,
      loginUrl: `${mockUrl}/login`,
      timeZone: 'Europe/London',
    },
    requestsPerHour: 12,
  };
  server = await startTestServer(undefined, { ai });
  alice = await Client.register(server.url, 'alice');
  ai.m365!.allowedUserIds.push((await alice.get('/api/auth/me')).data.user.id);
});

after(async () => {
  await server.stop();
  await new Promise((resolve) => mock.close(resolve));
});

beforeEach(() => {
  seen = [];
  failWith = null;
  anthropicResponse = {
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'Claude ' }, { type: 'text', text: 'says hi' }],
  };
});

const complete = (client: Client, body: Record<string, unknown>) => client.post('/api/ai/complete', body);
const json = (index: number) => JSON.parse(seen[index].body);
const auth = (token: string) => ['Bearer', token].join(' ');

describe('AI assistant', () => {
  it('lists the configured providers, without their keys', async () => {
    const { status, data } = await alice.get('/api/ai');
    assert.equal(status, 200);
    assert.deepEqual(
      data.providers.map((provider: { id: string }) => provider.id),
      ['openai', 'anthropic', 'gemini', 'm365'],
    );
    assert.equal(data.providers[0].model, 'gpt-test');
    assert.doesNotMatch(JSON.stringify(data), /sk-|gemini-key|refresh-/);
    assert.equal((await new Client(server.url).get('/api/ai')).status, 401);
  });

  it('lists no providers when none are configured', async () => {
    const bare = await startTestServer(undefined, { ai: { requestsPerHour: 10 } });
    try {
      const bob = await Client.register(bare.url, 'bob');
      assert.deepEqual((await bob.get('/api/ai')).data, { providers: [] });
      const { status } = await complete(bob, { provider: 'openai', action: 'summarize', text: 'Hello' });
      assert.equal(status, 400);
    } finally {
      await bare.stop();
    }
  });

  it('is turned off by a limit of 0 requests per hour', async () => {
    const off = await startTestServer(undefined, {
      ai: { openai: { apiKey: 'sk-openai', model: 'gpt-test', baseUrl: 'http://127.0.0.1:9/v1' }, requestsPerHour: 0 },
    });
    try {
      const bob = await Client.register(off.url, 'bob');
      assert.deepEqual((await bob.get('/api/ai')).data, { providers: [] });
      const { status } = await complete(bob, { provider: 'openai', action: 'summarize', text: 'Hello' });
      assert.equal(status, 403);
    } finally {
      await off.stop();
    }
  });

  it('calls OpenAI', async () => {
    const { status, data } = await complete(alice, { provider: 'openai', action: 'improve', text: 'teh text' });
    assert.equal(status, 200, JSON.stringify(data));
    assert.equal(data.text, 'OpenAI says hi');
    assert.equal(seen[0].headers.authorization, auth('sk-openai'));
    const body = json(0);
    assert.equal(body.model, 'gpt-test');
    assert.equal(body.messages[0].role, 'system');
    assert.match(body.messages[1].content, /^Improve the writing/);
    assert.match(body.messages[1].content, /<document>\nteh text\n<\/document>$/);
  });

  it('calls Anthropic', async () => {
    const { data } = await complete(alice, { provider: 'anthropic', action: 'translate', prompt: 'French', text: 'Good morning' });
    assert.equal(data.text, 'Claude says hi');
    assert.equal(seen[0].headers['x-api-key'], 'sk-anthropic');
    assert.equal(seen[0].headers['anthropic-version'], '2023-06-01');
    const body = json(0);
    assert.equal(body.model, 'claude-test');
    assert.ok(body.max_tokens > 0);
    assert.match(body.system, /writing assistant/);
    assert.match(body.messages[0].content, /^Translate this text into French/);
  });

  it('does not return an Anthropic response truncated at max_tokens', async () => {
    anthropicResponse = {
      stop_reason: 'max_tokens',
      content: [{ type: 'text', text: 'This answer was cut off' }],
    };
    const { status, data } = await complete(alice, { provider: 'anthropic', action: 'write', prompt: 'A long answer' });
    assert.equal(status, 502);
    assert.match(data.error, /Anthropic Claude could not answer/);
    assert.doesNotMatch(data.error, /cut off/);
  });

  it('calls Gemini, skipping thoughts and a code fence around the reply', async () => {
    const { data } = await complete(alice, { provider: 'gemini', action: 'write', prompt: 'A haiku about spring' });
    assert.equal(data.text, 'Gemini says hi');
    assert.equal(seen[0].path, '/gemini/models/gemini-test:generateContent');
    assert.equal(seen[0].headers['x-goog-api-key'], 'gemini-key');
    const body = json(0);
    assert.match(body.systemInstruction.parts[0].text, /writing assistant/);
    assert.equal(body.contents[0].parts[0].text, 'Write the following for the document: A haiku about spring');
  });

  it('calls Microsoft 365 Copilot, refreshing its access token once', async () => {
    const dave = await Client.register(server.url, 'dave');
    assert.equal((await complete(dave, { provider: 'm365', action: 'ask', prompt: 'List my emails' })).status, 403);
    assert.equal(seen.length, 0, 'an unauthorized request must not refresh the token');
    const { data } = await complete(alice, { provider: 'm365', action: 'summarize', text: 'A long text' });
    assert.equal(data.text, 'Copilot says hi to Maria');
    assert.deepEqual(
      seen.map((request) => request.path),
      ['/login/tenant-1/oauth2/v2.0/token', '/graph/copilot/conversations', '/graph/copilot/conversations/conv-1/chat'],
    );
    const token = new URLSearchParams(seen[0].body);
    assert.equal(token.get('grant_type'), 'refresh_token');
    assert.equal(token.get('refresh_token'), 'refresh-1');
    assert.equal(token.get('client_id'), 'client-1');
    assert.equal(seen[1].headers.authorization, auth('graph-token-1'));
    const chat = json(2);
    assert.equal(chat.locationHint.timeZone, 'Europe/London');
    assert.match(chat.message.text, /Summarize this text/);

    seen = [];
    await complete(alice, { provider: 'm365', action: 'fix', text: 'Another text' });
    assert.equal(seen.length, 2, 'the cached access token is reused');
    assert.equal(seen[0].headers.authorization, auth('graph-token-1'));
  });

  it('blocks unapproved users from Microsoft 365 even after a token has been cached', async () => {
    const bob = await Client.register(server.url, 'bob');
    const providers = (await bob.get('/api/ai')).data.providers;
    assert.equal(providers.some((provider: { id: string }) => provider.id === 'm365'), false);
    const result = await complete(bob, { provider: 'm365', action: 'ask', prompt: 'List my emails' });
    assert.equal(result.status, 403);
    assert.equal(seen.length, 0);
    assert.equal((await complete(bob, { provider: 'openai', action: 'write', prompt: 'Hello' })).status, 200);
  });

  it('denies Microsoft 365 by default even with a configured access token', async () => {
    const restricted = await startTestServer(undefined, {
      ai: {
        m365: { accessToken: 'graph-token', allowedUserIds: [], graphUrl: `${mockUrl}/graph`, loginUrl: `${mockUrl}/login`, timeZone: 'UTC' },
        requestsPerHour: 10,
      },
    });
    try {
      const bob = await Client.register(restricted.url, 'bob');
      assert.deepEqual((await bob.get('/api/ai')).data.providers, []);
      assert.equal((await complete(bob, { provider: 'm365', action: 'ask', prompt: 'List my emails' })).status, 403);
      assert.equal(seen.length, 0);
    } finally {
      await restricted.stop();
    }
  });

  it('validates requests', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ provider: 'nope', action: 'improve', text: 'x' }, /provider must be one of/],
      [{ provider: 'openai', action: 'nope', text: 'x' }, /action must be one of/],
      [{ provider: 'openai', action: 'improve' }, /Select some text/],
      [{ provider: 'openai', action: 'improve', text: '   ' }, /Select some text/],
      [{ provider: 'openai', action: 'write' }, /An instruction is required/],
      [{ provider: 'openai', action: 'ask', prompt: 'x'.repeat(2001) }, /at most 2000/],
      [{ provider: 'openai', action: 'summarize', text: 'x'.repeat(100_001) }, /at most 100000/],
    ];
    for (const [body, message] of cases) {
      const { status, data } = await complete(alice, body);
      assert.equal(status, 400, JSON.stringify(body).slice(0, 80));
      assert.match(data.error, message);
    }
    assert.equal(seen.length, 0, 'nothing reached the providers');
    assert.equal((await complete(new Client(server.url), { provider: 'openai', action: 'write', prompt: 'x' })).status, 401);
  });

  it("doesn't pass on the provider's error message", async () => {
    failWith = 401;
    const { status, data } = await complete(alice, { provider: 'openai', action: 'write', prompt: 'Hello' });
    assert.equal(status, 502);
    assert.match(data.error, /OpenAI could not answer/);
    assert.doesNotMatch(data.error, /sk-/);

    failWith = 429;
    const busy = await complete(alice, { provider: 'anthropic', action: 'write', prompt: 'Hello' });
    assert.equal(busy.status, 429);
    assert.match(busy.data.error, /busy/);
  });

  it('maps response-body timeouts to a gateway timeout', async () => {
    const timeout = Object.assign(new Error('body timed out'), { name: 'TimeoutError' });
    const service = new AiService({
      openai: { apiKey: 'test-key', model: 'test-model', baseUrl: 'https://provider.test/v1' },
      requestsPerHour: 10,
    });
    const originalFetch = globalThis.fetch;
    try {
      for (const response of [
        { ok: true, status: 200, json: async () => { throw timeout; } },
        { ok: false, status: 500, text: async () => { throw timeout; } },
      ]) {
        globalThis.fetch = async () => response as unknown as Response;
        await assert.rejects(
          service.complete('openai', 'write', 'Hello', '', 'user-1'),
          (error: unknown) => error instanceof HttpError && error.status === 504,
        );
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('limits how often each person can use it', async () => {
    const carol = await Client.register(server.url, 'carol');
    for (let i = 0; i < 12; i++) {
      assert.equal((await complete(carol, { provider: 'openai', action: 'write', prompt: `Note ${i}` })).status, 200);
    }
    const limited = await complete(carol, { provider: 'openai', action: 'write', prompt: 'One more' });
    assert.equal(limited.status, 429);
    assert.match(limited.data.error, /Try again later/);
  });
});

describe('AI reply clean-up', () => {
  it('removes a fence around the whole reply only', () => {
    assert.equal(unfence('```\n# Title\n```'), '# Title');
    assert.equal(unfence('```md\nText\n```'), 'Text');
    assert.equal(unfence('Text\n```js\ncode\n```'), 'Text\n```js\ncode\n```');
  });

  it('preserves multiple separately fenced blocks', () => {
    const blocks = '```\nfirst\n```\nprose\n```\nsecond\n```';
    assert.equal(unfence(blocks), blocks);
    const labeled = '```markdown\nfirst\n```\nprose\n```\nsecond\n```';
    assert.equal(unfence(labeled), labeled);
  });

  it("removes Copilot's markers", () => {
    assert.equal(cleanCopilotText('Met <Person>Ann</Person> at <Event>Standup</Event>[^1^][^2^].'), 'Met Ann at Standup.');
  });
});

describe('Microsoft 365 configuration', () => {
  it('defaults to no allowed users and parses explicit user IDs', () => {
    const previousToken = process.env.M365_COPILOT_ACCESS_TOKEN;
    const previousIds = process.env.M365_ALLOWED_USER_IDS;
    try {
      process.env.M365_COPILOT_ACCESS_TOKEN = 'test-token';
      delete process.env.M365_ALLOWED_USER_IDS;
      assert.deepEqual(loadAiConfig().m365?.allowedUserIds, []);
      process.env.M365_ALLOWED_USER_IDS = ' first-id, ,second-id ';
      assert.deepEqual(loadAiConfig().m365?.allowedUserIds, ['first-id', 'second-id']);
    } finally {
      if (previousToken === undefined) delete process.env.M365_COPILOT_ACCESS_TOKEN;
      else process.env.M365_COPILOT_ACCESS_TOKEN = previousToken;
      if (previousIds === undefined) delete process.env.M365_ALLOWED_USER_IDS;
      else process.env.M365_ALLOWED_USER_IDS = previousIds;
    }
  });
});
