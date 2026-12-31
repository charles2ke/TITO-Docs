// Serves the production build on a throwaway data directory for the end-to-end tests (see playwright.config.ts).
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server/index.ts';
import { createUser } from '../server/models.ts';
import { hashPassword } from '../server/security.ts';
import { makeAdmin } from '../server/make-admin.ts';

/**
 * A stand-in for an OpenAI-compatible API, so the AI assistant can be tested without a key. Text sent
 * with the request comes back as "Polished: <text>"; requests without text get a short draft.
 */
async function startMockAi(): Promise<Server> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const { messages } = JSON.parse(body || '{}') as { messages?: { content: string }[] };
      const message = messages?.at(-1)?.content ?? '';
      const text = /<document>\n([\s\S]*)\n<\/document>/.exec(message)?.[1];
      const reply = text ? `Polished: ${text}` : 'Welcome to **TitoDocs**, where teams write together.';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

const mockAi = await startMockAi();
const mockAiUrl = `http://127.0.0.1:${(mockAi.address() as AddressInfo).port}/v1`;
const dataDir = mkdtempSync(join(tmpdir(), 'titodocs-e2e-'));
const running = await startServer({
  config: {
    port: Number(process.env.E2E_PORT ?? 4790),
    host: '127.0.0.1',
    dataDir,
    production: true,
    ai: { openai: { apiKey: 'e2e', model: 'mock-model', baseUrl: mockAiUrl }, requestsPerHour: 1000 },
  },
  frontend: 'static',
});
// Only the command line can make the first admin, so this account is set up here instead of in auth.setup.ts.
createUser(running.db, { username: 'ada', displayName: 'Ada Admin', passwordHash: await hashPassword('admin-pass-123'), color: '#1c7ed6' });
makeAdmin(running.db, 'ada');
console.log(`TitoDocs (e2e) is running at ${running.url}`);

const stop = async () => {
  await running.close();
  mockAi.close();
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(0);
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
